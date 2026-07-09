import express from "express";
import path from "path";
import { createServer } from "http";
import { Server, Socket } from "socket.io";
import { createServer as createViteServer } from "vite";

interface Player {
  socketId: string;
  username: string;
  ticket: (number | null)[][];
  markedNumbers: number[];
  connected: boolean;
  disconnectTimeout?: NodeJS.Timeout;
}

interface PrizeWinner {
  username: string;
  socketId: string;
}

interface Room {
  code: string;
  hostId: string;
  hostName: string;
  status: "waiting" | "playing" | "finished";
  players: Player[];
  drawnNumbers: number[];
  remainingNumbers: number[];
  prizes: {
    earlyFive: PrizeWinner | null;
    topLine: PrizeWinner | null;
    middleLine: PrizeWinner | null;
    bottomLine: PrizeWinner | null;
    fullHouse: PrizeWinner | null;
  };
  autoDealer: boolean;
  dealerInterval: NodeJS.Timeout | null;
}

// Store active rooms in-memory
const rooms: Map<string, Room> = new Map();

// Generate unique 4-letter room code
function generateRoomCode(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let code = "";
  do {
    code = "";
    for (let i = 0; i < 4; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
  } while (rooms.has(code));
  return code;
}

// Generate valid Tambola (Housie) ticket: 3 rows, 9 columns
// - Each row has exactly 5 numbers and 4 empty spaces (null)
// - Col 0: 1-9, Col 1: 10-19, ..., Col 8: 80-90
// - Numbers sorted ascending inside each column
function generateTambolaTicket(): (number | null)[][] {
  let mask: number[][];
  let attempts = 0;

  while (attempts < 1000) {
    attempts++;
    mask = [
      Array(9).fill(0),
      Array(9).fill(0),
      Array(9).fill(0)
    ];

    // For each row, pick 5 random distinct columns
    for (let r = 0; r < 3; r++) {
      const cols: number[] = [];
      while (cols.length < 5) {
        const c = Math.floor(Math.random() * 9);
        if (!cols.includes(c)) cols.push(c);
      }
      for (const c of cols) {
        mask[r][c] = 1;
      }
    }

    // Validate: each column must have at least 1 number
    const colCounts = Array(9).fill(0);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 9; c++) {
        if (mask[r][c] === 1) colCounts[c]++;
      }
    }

    if (colCounts.every(count => count >= 1)) {
      break;
    }
  }

  // Create column pools
  const pools: number[][] = [];
  for (let c = 0; c < 9; c++) {
    const colPool: number[] = [];
    const start = c === 0 ? 1 : 10 * c;
    const end = c === 8 ? 90 : 10 * c + 9;
    for (let val = start; val <= end; val++) {
      colPool.push(val);
    }
    pools.push(colPool);
  }

  const ticket: (number | null)[][] = [
    Array(9).fill(null),
    Array(9).fill(null),
    Array(9).fill(null)
  ];

  // Fill ticket cells
  for (let c = 0; c < 9; c++) {
    const colRows: number[] = [];
    for (let r = 0; r < 3; r++) {
      if (mask[r][c] === 1) {
        colRows.push(r);
      }
    }
    const count = colRows.length;
    
    // Pick 'count' random numbers from pool
    const selected: number[] = [];
    const poolCopy = [...pools[c]];
    for (let i = 0; i < count; i++) {
      const idx = Math.floor(Math.random() * poolCopy.length);
      selected.push(poolCopy.splice(idx, 1)[0]);
    }
    
    // Sort ascending
    selected.sort((a, b) => a - b);
    
    // Distribute sorted numbers to the marked rows in column c
    for (let i = 0; i < count; i++) {
      ticket[colRows[i]][c] = selected[i];
    }
  }

  return ticket;
}

// Generate pool of numbers 1-90 and shuffle them
function generateShuffledPool(): number[] {
  const pool = Array.from({ length: 90 }, (_, i) => i + 1);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool;
}

// Calculate live points for a player
function calculatePlayerPoints(player: Player, room: Room): number {
  let points = 0;

  const drawnCountInRow = [0, 0, 0];
  let totalDrawnNumbersOnTicket = 0;

  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 9; c++) {
      const val = player.ticket[r][c];
      if (val !== null) {
        if (room.drawnNumbers.includes(val)) {
          drawnCountInRow[r]++;
          totalDrawnNumbersOnTicket++;
        }
      }
    }
  }

  // 10 points for completing first (top) line
  if (drawnCountInRow[0] === 5) {
    points += 10;
  }
  // 10 points for completing middle line
  if (drawnCountInRow[1] === 5) {
    points += 10;
  }
  // 10 points for completing last (bottom) line
  if (drawnCountInRow[2] === 5) {
    points += 10;
  }
  // 5 points for completing early five
  if (totalDrawnNumbersOnTicket >= 5) {
    points += 5;
  }
  // 20 points for full house
  if (totalDrawnNumbersOnTicket === 15) {
    points += 20;
  }

  // First claim bonuses
  if (room.prizes.earlyFive?.username === player.username) {
    points += 5;
  }
  if (room.prizes.topLine?.username === player.username) {
    points += 10;
  }
  if (room.prizes.middleLine?.username === player.username) {
    points += 10;
  }
  if (room.prizes.bottomLine?.username === player.username) {
    points += 10;
  }
  if (room.prizes.fullHouse?.username === player.username) {
    points += 20;
  }

  return points;
}

async function startServer() {
  const app = express();
  const PORT = 3000;
  const httpServer = createServer(app);

  const io = new Server(httpServer, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"]
    }
  });

  // REST API Endpoints (health check)
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", roomsActive: rooms.size });
  });

  // Socket.io Game Logic
  io.on("connection", (socket: Socket) => {
    let currentRoomCode: string | null = null;
    let myUsername: string | null = null;

    // Helper to send game logs to room
    const emitLog = (roomCode: string, sender: string, text: string, type: "system" | "chat" | "prize" | "draw" = "system") => {
      io.to(roomCode).emit("chat-message", {
        sender,
        text,
        type,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      });
    };

    // Helper to broadcast players update with live points to everyone in a room
    const broadcastPlayersUpdate = (roomCode: string) => {
      const r = rooms.get(roomCode);
      if (!r) return;
      io.to(roomCode).emit("players-update", {
        players: r.players.map(p => ({
          username: p.username,
          socketId: p.socketId,
          connected: p.connected,
          points: calculatePlayerPoints(p, r)
        }))
      });
    };

    // 1. CREATE ROOM
    socket.on("create-room", ({ username }: { username: string }) => {
      const cleanUsername = username.trim().substring(0, 16) || "Host";
      const code = generateRoomCode();
      const ticket = generateTambolaTicket();

      const newRoom: Room = {
        code,
        hostId: socket.id,
        hostName: cleanUsername,
        status: "waiting",
        players: [{
          socketId: socket.id,
          username: cleanUsername,
          ticket,
          markedNumbers: [],
          connected: true
        }],
        drawnNumbers: [],
        remainingNumbers: [],
        prizes: {
          earlyFive: null,
          topLine: null,
          middleLine: null,
          bottomLine: null,
          fullHouse: null
        },
        autoDealer: false,
        dealerInterval: null
      };

      rooms.set(code, newRoom);
      currentRoomCode = code;
      myUsername = cleanUsername;

      socket.join(code);
      
      socket.emit("room-created", {
        roomCode: code,
        username: cleanUsername,
        ticket,
        players: newRoom.players.map(p => ({ username: p.username, socketId: p.socketId, connected: p.connected, points: calculatePlayerPoints(p, newRoom) })),
        hostId: newRoom.hostId,
        hostName: newRoom.hostName,
        status: newRoom.status,
        prizes: newRoom.prizes
      });

      emitLog(code, "System", `${cleanUsername} created the room ${code}!`, "system");
    });

    // 2. JOIN ROOM
    socket.on("join-room", ({ roomCode, username }: { roomCode: string; username: string }) => {
      const code = roomCode.toUpperCase().trim();
      const cleanUsername = username.trim().substring(0, 16) || `Player_${Math.floor(1000 + Math.random() * 9000)}`;

      const room = rooms.get(code);
      if (!room) {
        socket.emit("error-message", "Room not found. Please verify the code.");
        return;
      }

      // Check if username is already registered in this room
      const existingPlayer = room.players.find(p => p.username.toLowerCase() === cleanUsername.toLowerCase());

      if (existingPlayer) {
        // This is a reconnection/rejoin request!
        if (existingPlayer.connected) {
          socket.emit("error-message", "Username already taken in this room.");
          return;
        }

        // Clear any pending disconnect cleanup timeout
        if (existingPlayer.disconnectTimeout) {
          clearTimeout(existingPlayer.disconnectTimeout);
          existingPlayer.disconnectTimeout = undefined;
        }

        // Update player credentials
        existingPlayer.socketId = socket.id;
        existingPlayer.connected = true;

        currentRoomCode = code;
        myUsername = existingPlayer.username; // Use existing exact casing
        socket.join(code);

        // Tell the rejoining player about the current state, including their original ticket and markedNumbers!
        socket.emit("room-joined", {
          roomCode: code,
          username: existingPlayer.username,
          ticket: existingPlayer.ticket,
          markedNumbers: existingPlayer.markedNumbers,
          players: room.players.map(p => ({ username: p.username, socketId: p.socketId, connected: p.connected, points: calculatePlayerPoints(p, room) })),
          hostId: room.hostId,
          hostName: room.hostName,
          status: room.status,
          prizes: room.prizes,
          drawnNumbers: room.drawnNumbers
        });

        // Broadcast players update to everyone in the room
        broadcastPlayersUpdate(code);

        emitLog(code, "System", `${existingPlayer.username} reconnected to the room!`, "system");
        return;
      }

      // Brand new player joining!
      if (room.status !== "waiting") {
        socket.emit("error-message", "This game has already started or finished.");
        return;
      }

      const ticket = generateTambolaTicket();
      room.players.push({
        socketId: socket.id,
        username: cleanUsername,
        ticket,
        markedNumbers: [],
        connected: true
      });

      currentRoomCode = code;
      myUsername = cleanUsername;
      socket.join(code);

      // Tell the single joiner about their state
      socket.emit("room-joined", {
        roomCode: code,
        username: cleanUsername,
        ticket,
        markedNumbers: [],
        players: room.players.map(p => ({ username: p.username, socketId: p.socketId, connected: p.connected, points: calculatePlayerPoints(p, room) })),
        hostId: room.hostId,
        hostName: room.hostName,
        status: room.status,
        prizes: room.prizes,
        drawnNumbers: room.drawnNumbers
      });

      // Update players list for everyone else
      broadcastPlayersUpdate(code);

      emitLog(code, "System", `${cleanUsername} joined the lobby!`, "system");
    });

    // 3. START GAME (Host only)
    socket.on("start-game", () => {
      if (!currentRoomCode) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      if (myUsername !== room.hostName) {
        socket.emit("error-message", "Only the host can start the game.");
        return;
      }

      if (room.players.length < 3) {
        socket.emit("error-message", "Minimum 3 connected persons are required to start the game.");
        return;
      }

      room.status = "playing";
      room.remainingNumbers = generateShuffledPool();
      room.drawnNumbers = [];

      io.to(currentRoomCode).emit("game-started", {
        status: "playing",
        drawnNumbers: room.drawnNumbers
      });

      emitLog(currentRoomCode, "System", "The game has started! Let's play Housie!", "system");
    });

    // 4. DRAW NUMBER (Host manually or inside automated dealer helper)
    const drawNextNumber = (room: Room) => {
      if (room.remainingNumbers.length === 0) {
        emitLog(room.code, "Dealer", "All 90 numbers have been drawn!", "system");
        if (room.dealerInterval) {
          clearInterval(room.dealerInterval);
          room.dealerInterval = null;
        }
        room.autoDealer = false;
        io.to(room.code).emit("auto-dealer-update", { autoDealer: false });
        return;
      }

      const nextVal = room.remainingNumbers.pop()!;
      room.drawnNumbers.push(nextVal);

      io.to(room.code).emit("number-drawn", {
        number: nextVal,
        drawnNumbers: room.drawnNumbers
      });

      emitLog(room.code, "Dealer", `Number ${nextVal} has been drawn!`, "draw");

      // Broadcast live points updates
      broadcastPlayersUpdate(room.code);
    };

    socket.on("draw-number", ({ number }: { number?: number } = {}) => {
      if (!currentRoomCode) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      if (myUsername !== room.hostName) {
        socket.emit("error-message", "Only the host can draw numbers.");
        return;
      }

      if (room.status !== "playing") return;

      if (number !== undefined) {
        // Draw the specific host-chosen number
        if (room.drawnNumbers.includes(number)) {
          socket.emit("error-message", `Number ${number} has already been drawn.`);
          return;
        }
        if (number < 1 || number > 90) {
          socket.emit("error-message", "Invalid number chosen.");
          return;
        }

        // Remove from remaining
        room.remainingNumbers = room.remainingNumbers.filter((n) => n !== number);
        room.drawnNumbers.push(number);

        io.to(currentRoomCode).emit("number-drawn", {
          number,
          drawnNumbers: room.drawnNumbers,
        });

        emitLog(currentRoomCode, "Dealer", `Host chose and drew Number ${number}!`, "draw");

        // Broadcast live points updates
        broadcastPlayersUpdate(currentRoomCode);

        if (room.remainingNumbers.length === 0) {
          emitLog(room.code, "Dealer", "All 90 numbers have been drawn!", "system");
          if (room.dealerInterval) {
            clearInterval(room.dealerInterval);
            room.dealerInterval = null;
          }
          room.autoDealer = false;
          io.to(room.code).emit("auto-dealer-update", { autoDealer: false });
        }
      } else {
        // Draw randomly
        drawNextNumber(room);
      }
    });

    // 4.3 TOGGLE MARKED NUMBER
    socket.on("toggle-mark", ({ number }: { number: number }) => {
      if (!currentRoomCode || !myUsername) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      const player = room.players.find(p => p.username === myUsername);
      if (!player) return;

      if (player.markedNumbers.includes(number)) {
        player.markedNumbers = player.markedNumbers.filter(n => n !== number);
      } else {
        player.markedNumbers.push(number);
      }
    });

    // 4.5 BECOME HOST (Players can choose who is host and who is player)
    socket.on("become-host", () => {
      if (!currentRoomCode || !myUsername) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      room.hostId = socket.id;
      room.hostName = myUsername;

      io.to(currentRoomCode).emit("host-changed", {
        hostId: room.hostId,
        hostName: room.hostName
      });

      emitLog(currentRoomCode, "System", `${myUsername} is now the Host / Dealer!`, "system");
    });

    socket.on("change-host", ({ username }: { username: string }) => {
      if (!currentRoomCode) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      const targetPlayer = room.players.find((p) => p.username === username);
      if (!targetPlayer) return;

      room.hostId = targetPlayer.socketId;
      room.hostName = targetPlayer.username;

      io.to(currentRoomCode).emit("host-changed", {
        hostId: room.hostId,
        hostName: room.hostName
      });

      emitLog(currentRoomCode, "System", `${targetPlayer.username} has been made the Host / Dealer!`, "system");
    });

    // 5. TOGGLE AUTOMATED DEALER (Host only)
    socket.on("toggle-auto-dealer", ({ active }: { active: boolean }) => {
      if (!currentRoomCode) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      if (myUsername !== room.hostName) {
        socket.emit("error-message", "Only the host can configure the dealer.");
        return;
      }

      if (room.status !== "playing") return;

      room.autoDealer = active;

      if (active) {
        if (room.dealerInterval) clearInterval(room.dealerInterval);
        
        // Draw the first one immediately, then repeat every 5 seconds
        drawNextNumber(room);

        room.dealerInterval = setInterval(() => {
          const activeRoom = rooms.get(room.code);
          if (activeRoom && activeRoom.status === "playing" && activeRoom.autoDealer) {
            drawNextNumber(activeRoom);
          } else {
            if (activeRoom?.dealerInterval) {
              clearInterval(activeRoom.dealerInterval);
              activeRoom.dealerInterval = null;
            }
          }
        }, 5000);

        emitLog(room.code, "System", "Automated dealer enabled (drawing every 5 seconds).", "system");
      } else {
        if (room.dealerInterval) {
          clearInterval(room.dealerInterval);
          room.dealerInterval = null;
        }
        emitLog(room.code, "System", "Automated dealer paused.", "system");
      }

      io.to(room.code).emit("auto-dealer-update", { autoDealer: active });
    });

    // 6. CLAIM PRIZE
    socket.on("claim-prize", ({ prize }: { prize: "earlyFive" | "topLine" | "middleLine" | "bottomLine" | "fullHouse" }) => {
      if (!currentRoomCode || !myUsername) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      if (room.status !== "playing") {
        socket.emit("error-message", "Prizes can only be claimed while playing.");
        return;
      }

      if (room.prizes[prize]) {
        socket.emit("error-message", `The ${prize} prize was already claimed by ${room.prizes[prize]?.username}!`);
        return;
      }

      const player = room.players.find(p => p.socketId === socket.id);
      if (!player) return;

      // Independent server validation of player's ticket numbers against actually drawn numbers
      let claimIsValid = false;
      let drawnCountInRow = [0, 0, 0];
      let totalDrawnNumbersOnTicket = 0;

      // Check numbers
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 9; c++) {
          const val = player.ticket[r][c];
          if (val !== null) {
            const isDrawn = room.drawnNumbers.includes(val);
            if (isDrawn) {
              drawnCountInRow[r]++;
              totalDrawnNumbersOnTicket++;
            }
          }
        }
      }

      // Check specific claims
      if (prize === "earlyFive") {
        if (totalDrawnNumbersOnTicket >= 5) {
          claimIsValid = true;
        }
      } else if (prize === "topLine") {
        if (drawnCountInRow[0] === 5) {
          claimIsValid = true;
        }
      } else if (prize === "middleLine") {
        if (drawnCountInRow[1] === 5) {
          claimIsValid = true;
        }
      } else if (prize === "bottomLine") {
        if (drawnCountInRow[2] === 5) {
          claimIsValid = true;
        }
      } else if (prize === "fullHouse") {
        if (totalDrawnNumbersOnTicket === 15) {
          claimIsValid = true;
        }
      }

      if (claimIsValid) {
        room.prizes[prize] = {
          username: player.username,
          socketId: socket.id
        };

        io.to(currentRoomCode).emit("prize-claimed", {
          prize,
          winner: player.username,
          prizes: room.prizes
        });

        // Broadcast points updates right after updating room.prizes!
        broadcastPlayersUpdate(currentRoomCode);

        const labelMap = {
          earlyFive: "Early Five (First 5 numbers)",
          topLine: "Top Line (First row)",
          middleLine: "Middle Line (Second row)",
          bottomLine: "Bottom Line (Third row)",
          fullHouse: "Full House (All 15 numbers)"
        };

        emitLog(currentRoomCode, "Winner", `${player.username} has claimed ${labelMap[prize]}! 🏆`, "prize");

        // If Full House is won, end the game!
        if (prize === "fullHouse") {
          room.status = "finished";
          if (room.dealerInterval) {
            clearInterval(room.dealerInterval);
            room.dealerInterval = null;
          }
          room.autoDealer = false;

          let highestPoints = -1;
          let winnerUsername = "";

          room.players.forEach(p => {
            const pts = calculatePlayerPoints(p, room);
            if (pts > highestPoints) {
              highestPoints = pts;
              winnerUsername = p.username;
            }
          });

          io.to(currentRoomCode).emit("game-finished", {
            prizes: room.prizes,
            winner: winnerUsername,
            points: highestPoints
          });
          emitLog(currentRoomCode, "System", `Full House has been claimed! The game has concluded. Congratulations to ${winnerUsername} for winning the match with ${highestPoints} points!`, "system");

          // Ensure scores are final and broadcasted
          broadcastPlayersUpdate(currentRoomCode);
        }
      } else {
        // Punish with alert or message
        socket.emit("bogus-claim", {
          prize,
          message: `Bogus Claim! Your numbers do not match the drawn pool. Check carefully!`
        });
        emitLog(currentRoomCode, "System", `${player.username} made a BOGUS claim for ${prize}! ❌`, "system");
      }
    });

    // 7. CHAT MESSAGE
    socket.on("send-chat", ({ text }: { text: string }) => {
      if (!currentRoomCode || !myUsername) return;
      const cleanText = text.trim().substring(0, 200);
      if (!cleanText) return;

      emitLog(currentRoomCode, myUsername, cleanText, "chat");
    });

    // 8. DISCONNECT
    socket.on("disconnect", () => {
      if (!currentRoomCode || !myUsername) return;
      const room = rooms.get(currentRoomCode);
      if (!room) return;

      const player = room.players.find(p => p.username === myUsername);
      if (!player) return;

      // Mark player as disconnected
      player.connected = false;

      // Emit a friendly waiting log in chat
      emitLog(currentRoomCode, "System", `${myUsername} temporarily disconnected. Waiting for reconnection...`, "system");

      // Notify other players in the room immediately
      io.to(currentRoomCode).emit("players-update", {
        players: room.players.map(p => ({ username: p.username, socketId: p.socketId, connected: p.connected }))
      });

      // Clear any previous timeout
      if (player.disconnectTimeout) {
        clearTimeout(player.disconnectTimeout);
      }

      if (room.status === "waiting") {
        // In lobby: 15 seconds grace period before removal
        const discUsername = myUsername;
        const discRoomCode = currentRoomCode;

        player.disconnectTimeout = setTimeout(() => {
          const activeRoom = rooms.get(discRoomCode);
          if (!activeRoom) return;

          // Check if player has since reconnected
          const checkPlayer = activeRoom.players.find(p => p.username === discUsername);
          if (checkPlayer && checkPlayer.connected) return;

          // Remove the player
          activeRoom.players = activeRoom.players.filter(p => p.username !== discUsername);

          // If no connected players are left in the room, delete it
          const anyConnected = activeRoom.players.some(p => p.connected);
          if (activeRoom.players.length === 0 || !anyConnected) {
            if (activeRoom.dealerInterval) {
              clearInterval(activeRoom.dealerInterval);
            }
            rooms.delete(discRoomCode);
            return;
          }

          // Reassign host if the host permanently left the lobby
          if (discUsername === activeRoom.hostName && activeRoom.players.length > 0) {
            const nextPlayer = activeRoom.players.find(p => p.connected) || activeRoom.players[0];
            activeRoom.hostId = nextPlayer.socketId;
            activeRoom.hostName = nextPlayer.username;

            io.to(discRoomCode).emit("host-changed", {
              hostId: activeRoom.hostId,
              hostName: activeRoom.hostName
            });

            emitLog(discRoomCode, "System", `Host left. ${nextPlayer.username} is now the host!`, "system");
          }

          // Broadcast players list update
          io.to(discRoomCode).emit("players-update", {
            players: activeRoom.players.map(p => ({ username: p.username, socketId: p.socketId, connected: p.connected }))
          });

          emitLog(discRoomCode, "System", `${discUsername} left the lobby.`, "system");
        }, 15000);
      } else {
        // In live game: Keep their seat indefinitely but schedule a clean-up if the room is completely abandoned
        const discRoomCode = currentRoomCode;
        const stillConnected = room.players.some(p => p.connected);

        if (!stillConnected) {
          // If absolutely everyone disconnected, delete after 5 minutes of inactivity
          player.disconnectTimeout = setTimeout(() => {
            const activeRoom = rooms.get(discRoomCode);
            if (!activeRoom) return;

            const nowAnyConnected = activeRoom.players.some(p => p.connected);
            if (!nowAnyConnected) {
              if (activeRoom.dealerInterval) {
                clearInterval(activeRoom.dealerInterval);
              }
              rooms.delete(discRoomCode);
            }
          }, 5 * 60 * 1000); // 5 minutes
        }
      }
    });
  });

  // Serve static assets / Vite files
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`[Housie Server] Running on port ${PORT}`);
  });
}

startServer();
