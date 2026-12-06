const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const multer = require('multer');
const QRCode = require('qrcode');
const cloudinary = require('cloudinary').v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingTimeout: 60000,
  pingInterval: 25000
});

const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '10mb' }));

const upload = multer({ dest: 'uploads/' });

let HARDCODED_KEYS = ['MLK26-POGR-EBNY-AK01'];
try {
  HARDCODED_KEYS = require('./keys.json');
} catch (e) {
  console.error('Error loading keys.json:', e);
}

const activeLicenses = {};

function validateLicenseKey(key) {
  if (!key) return { valid: false, message: 'Ключ ліцензії відсутній!' };
  
  const cleanKey = key.trim().toUpperCase();
  const exists = HARDCODED_KEYS.some(k => k.toUpperCase() === cleanKey);

  if (!exists) {
    return { valid: false, message: 'Недійсний ключ ліцензії!' };
  }

  const now = new Date();

  if (!activeLicenses[cleanKey]) {
    const exp = new Date();
    exp.setDate(exp.getDate() + 365);
    activeLicenses[cleanKey] = {
      activatedAt: now.toISOString(),
      expiresAt: exp.toISOString()
    };
    return { valid: true, expiresAt: exp.toISOString() };
  }

  const lic = activeLicenses[cleanKey];
  if (new Date(lic.expiresAt) < now) {
    return { valid: false, message: 'Термін дії вашої ліцензії закінчився!' };
  }

  return { valid: true, expiresAt: lic.expiresAt };
}

app.post('/api/license/verify', (req, res) => {
  const { licenseKey } = req.body;
  const result = validateLicenseKey(licenseKey);
  res.json(result);
});

const rooms = {};

function generatePin() {
  let pin;
  do {
    pin = Math.floor(1000 + Math.random() * 9000).toString();
  } while (rooms[pin]);
  return pin;
}

app.post('/api/upload-image', upload.single('image'), async (req, res) => {
  if (!req.file) return res.json({ success: true, imageUrl: null });
  try {
    const uploadResult = await cloudinary.uploader.upload(req.file.path);
    res.json({ success: true, imageUrl: uploadResult.secure_url });
  } catch (e) {
    console.error('Cloudinary error:', e);
    res.status(500).json({ success: false, message: 'Ошибка загрузки изображения' });
  }
});

app.post('/api/rooms/create', (req, res) => {
  const { questions, licenseKey } = req.body;
  
  const licCheck = validateLicenseKey(licenseKey);
  if (!licCheck.valid) {
    return res.status(403).json({ success: false, message: licCheck.message });
  }

  if (!Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ success: false, message: 'Викторина должна содержать хотя бы один вопрос!' });
  }

  const pin = generatePin();
  rooms[pin] = {
    pin,
    questions,
    players: {}, // храним по нормализованному имени, чтобы не терять при реконнекте
    currentQuestionIndex: -1,
    questionActive: false,
    answersCount: 0,
    answerCounts: [0, 0, 0, 0],
    timer: null,
    countdownTimer: null,
    timeLeft: 0,
    isPaused: false
  };

  res.json({ success: true, pin });
});

function getActivePlayersList(room) {
  return Object.values(room.players).filter(p => !p.kicked);
}

io.on('connection', (socket) => {
  socket.on('host-join', async ({ pin }) => {
    const room = rooms[pin];
    if (!room) {
      return socket.emit('error-msg', 'Комната не найдена или была закрыта!');
    }

    socket.join(`room_${pin}`);
    socket.roomPin = pin;

    let qrDataUrl = null;
    let playerUrl = '';

    try {
      const hostHeader = socket.handshake.headers.host || 'moi-ludi-kahoot.onrender.com';
      const protocol = socket.handshake.headers['x-forwarded-proto'] || 'https';
      playerUrl = `${protocol}://${hostHeader}/player.html?pin=${pin}`;
      
      qrDataUrl = await QRCode.toDataURL(playerUrl, {
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 300
      });
    } catch (err) {
      console.error('QR code generation fail:', err);
    }

    socket.emit('init-host', {
      pin,
      players: getActivePlayersList(room),
      qrCode: qrDataUrl,
      playerUrl: playerUrl,
      questionsCount: room.questions.length
    });
  });

  socket.on('player-join', ({ pin, name, isReconnect }, callback) => {
    const cleanPin = (pin || '').trim();
    const cleanName = (name || '').trim();
    const room = rooms[cleanPin];

    if (!room) {
      return callback({ success: false, message: 'Невірний PIN або гра не існує!' });
    }
    if (!cleanName) {
      return callback({ success: false, message: 'Введіть ваше ім\'я!' });
    }

    const nameKey = cleanName.toLowerCase();
    let player = room.players[nameKey];

    if (player) {
      if (player.kicked) {
        return callback({ success: false, message: 'Ви були видалені ведучим!' });
      }
      // Если игрок переподключается или заходит с тем же именем после обрыва связи
      if (isReconnect || !player.connected) {
        player.id = socket.id;
        player.connected = true;
      } else {
        return callback({ success: false, message: 'Це ім\'я вже зайняте в грі!' });
      }
    } else {
      player = {
        id: socket.id,
        name: cleanName,
        score: 0,
        hasAnswered: false,
        connected: true,
        kicked: false
      };
      room.players[nameKey] = player;
    }

    socket.join(`room_${cleanPin}`);
    socket.roomPin = cleanPin;
    socket.playerKey = nameKey;

    io.to(`room_${cleanPin}`).emit('update-players', getActivePlayersList(room));

    // Если игра уже идет и раунд активен — сразу отправляем текущий вопрос игроку
    let activeQuestion = null;
    if (room.questionActive && room.currentQuestionIndex >= 0 && !player.hasAnswered) {
      const q = room.questions[room.currentQuestionIndex];
      activeQuestion = {
        type: q.type || 'quiz',
        question: q.question,
        image: q.image,
        options: q.options,
        questionIndex: room.currentQuestionIndex + 1,
        totalQuestions: room.questions.length,
        optionsCount: q.options.length,
        timeLimit: room.timeLeft
      };
    }

    callback({
      success: true,
      score: player.score,
      hasAnswered: player.hasAnswered,
      questionActive: room.questionActive,
      activeQuestion
    });
  });

  socket.on('kick-player', (playerId) => {
    const pin = socket.roomPin;
    const room = rooms[pin];
    if (!room) return;

    const playerEntry = Object.entries(room.players).find(([_, p]) => p.id === playerId);
    if (playerEntry) {
      const [key, player] = playerEntry;
      player.kicked = true;
      delete room.players[key];
      io.to(playerId).emit('kicked');
      io.to(`room_${pin}`).emit('update-players', getActivePlayersList(room));
    }
  });

  socket.on('next-question', () => {
    const pin = socket.roomPin;
    const room = rooms[pin];
    if (!room || room.questions.length === 0) return;

    if (room.currentQuestionIndex === -1) {
      let countdown = 5;
      io.to(`room_${pin}`).emit('start-countdown', { count: countdown });

      if (room.countdownTimer) clearInterval(room.countdownTimer);
      room.countdownTimer = setInterval(() => {
        countdown--;
        if (countdown > 0) {
          io.to(`room_${pin}`).emit('countdown-tick', { count: countdown });
        } else {
          clearInterval(room.countdownTimer);
          room.currentQuestionIndex++;
          startQuestion(pin);
        }
      }, 1000);
    } else {
      room.currentQuestionIndex++;
      if (room.currentQuestionIndex >= room.questions.length) {
        const leaderboard = getActivePlayersList(room).sort((a, b) => b.score - a.score);
        io.to(`room_${pin}`).emit('game-over', leaderboard);
        return;
      }
      startQuestion(pin);
    }
  });

  function startQuestion(pin) {
    const room = rooms[pin];
    if (!room) return;

    const q = room.questions[room.currentQuestionIndex];
    room.questionActive = true;
    room.answersCount = 0;
    room.answerCounts = [0, 0, 0, 0];
    room.timeLeft = q.timeLimit || 20;
    room.isPaused = false;

    Object.values(room.players).forEach(p => p.hasAnswered = false);

    const payload = {
      type: q.type || 'quiz',
      question: q.question,
      image: q.image,
      options: q.options,
      correctIndex: q.correctIndex,
      timeLimit: room.timeLeft,
      questionIndex: room.currentQuestionIndex + 1,
      totalQuestions: room.questions.length
    };

    io.to(`room_${pin}`).emit('show-question', payload);

    // Отправляем игроку и текст вопроса, и массив вариантов ответа
    io.to(`room_${pin}`).emit('show-question-player', {
      type: q.type || 'quiz',
      question: q.question,
      image: q.image,
      options: q.options,
      questionIndex: room.currentQuestionIndex + 1,
      totalQuestions: room.questions.length,
      optionsCount: q.options.length,
      timeLimit: room.timeLeft
    });

    if (room.timer) clearInterval(room.timer);
    room.timer = setInterval(() => {
      if (!room.isPaused) {
        room.timeLeft--;
        io.to(`room_${pin}`).emit('timer-tick', room.timeLeft);

        if (room.timeLeft <= 0) {
          clearInterval(room.timer);
          endQuestion(pin);
        }
      }
    }, 1000);
  }

  socket.on('toggle-pause', () => {
    const room = rooms[socket.roomPin];
    if (room) {
      room.isPaused = !room.isPaused;
      io.to(`room_${socket.roomPin}`).emit('pause-state-changed', room.isPaused);
    }
  });

  socket.on('add-time', (seconds) => {
    const room = rooms[socket.roomPin];
    if (room && room.questionActive) {
      room.timeLeft += seconds;
      io.to(`room_${socket.roomPin}`).emit('timer-tick', room.timeLeft);
    }
  });

  socket.on('force-end-question', () => {
    const room = rooms[socket.roomPin];
    if (room && room.questionActive) {
      if (room.timer) clearInterval(room.timer);
      endQuestion(socket.roomPin);
    }
  });

  socket.on('submit-answer', ({ optionIndex }) => {
    const pin = socket.roomPin;
    const room = rooms[pin];
    if (!room || !room.questionActive) return;

    const player = room.players[socket.playerKey];
    if (!player || player.hasAnswered) return;

    player.hasAnswered = true;
    room.answersCount++;
    if (optionIndex >= 0 && optionIndex <= 3) {
      room.answerCounts[optionIndex]++;
    }

    const currentQ = room.questions[room.currentQuestionIndex];
    const isCorrect = optionIndex === currentQ.correctIndex;

    if (isCorrect) {
      const bonus = room.timeLeft * 10;
      player.score += 500 + bonus;
    }

    const sorted = getActivePlayersList(room).sort((a, b) => b.score - a.score);
    const rank = sorted.findIndex(p => p.name === player.name) + 1;

    socket.emit('answer-result', { isCorrect, score: player.score, rank, total: sorted.length });
    
    const connectedPlayers = getActivePlayersList(room).filter(p => p.connected).length;
    io.to(`room_${pin}`).emit('answer-count-update', {
      answersCount: room.answersCount,
      totalPlayers: connectedPlayers || getActivePlayersList(room).length
    });

    if (room.answersCount >= connectedPlayers && connectedPlayers > 0) {
      clearInterval(room.timer);
      endQuestion(pin);
    }
  });

  socket.on('disconnect', () => {
    const pin = socket.roomPin;
    const room = rooms[pin];
    // НЕ удаляем игрока из комнаты, а просто помечаем как временно отключенного,
    // чтобы при возврате в браузер или восстановлении 4G его очки не сгорели!
    if (room && socket.playerKey && room.players[socket.playerKey]) {
      room.players[socket.playerKey].connected = false;
    }
  });

  function endQuestion(pin) {
    const room = rooms[pin];
    if (!room) return;

    room.questionActive = false;
    const leaderboard = getActivePlayersList(room).sort((a, b) => b.score - a.score);

    const currentQNum = room.currentQuestionIndex + 1;
    const isFinalQuestion = currentQNum === room.questions.length;
    const showLeaderboard = (currentQNum % 3 === 0) || isFinalQuestion;

    io.to(`room_${pin}`).emit('question-ended', {
      correctIndex: room.questions[room.currentQuestionIndex].correctIndex,
      leaderboard,
      showLeaderboard,
      stats: room.answerCounts
    });
  }
});

server.listen(PORT, () => {
  console.log(`Kahoot server running on port ${PORT}`);
});
