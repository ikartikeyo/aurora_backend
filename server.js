import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import youtubedl from 'youtube-dl-exec';
import yts from 'yt-search';
import axios from 'axios';
import cors from 'cors';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

const PORT = process.env.PORT || 3001;
const PUBLIC_BACKEND_URL = (process.env.PUBLIC_BACKEND_URL || 'https://aurora-backend-uh5v.onrender.com').replace(/\/$/, '');
const YTDLP_JS_RUNTIME = process.env.YT_DLP_JS_RUNTIME || 'node';
const YTDLP_REMOTE_COMPONENTS = process.env.YT_DLP_REMOTE_COMPONENTS || 'ejs:github';

function detectAudioContentType(chunk) {
  if (chunk.length >= 8 && chunk.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'audio/mp4';
  }
  if (chunk.length >= 4 && chunk.subarray(0, 4).toString('hex') === '1a45dfa3') {
    return 'audio/webm';
  }
  if (chunk.length >= 4 && chunk.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (chunk.length >= 3 && chunk.subarray(0, 3).toString('ascii') === 'ID3') {
    return 'audio/mpeg';
  }
  if (chunk.length >= 2 && chunk[0] === 0xff && (chunk[1] & 0xe0) === 0xe0) {
    return 'audio/mpeg';
  }
  return 'application/octet-stream';
}

// Keep track of rooms
// Room structure: {
//   [code]: {
//     host: WebSocket | null,
//     receivers: Array<{ id: string, ws: WebSocket, deviceName: string, channel: string, ping: number }>,
//     state: {
//       playing: boolean,
//       currentTime: number,
//       lastUpdated: number, // server timestamp
//       track: { url: string, title: string, artist: string, duration: number, thumbnail: string } | null
//     }
//   }
// }
const rooms = {};

// Keep track of all active client sockets and their pairing metadata
// Map key: deviceId -> value: { ws, id, ip, deviceName, discoverable, roomCode, isHost, ping, channel }
const clients = new Map();

const clientDistPath = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
}

// Serve frontend
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) {
    return next();
  }
  if (fs.existsSync(path.join(clientDistPath, 'index.html'))) {
    res.sendFile(path.join(clientDistPath, 'index.html'));
  } else {
    res.send('AuraSync API Server is running! Front-end is hosted elsewhere.');
  }
});

// REST Endpoints
app.get('/api/room/check', (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).json({ error: 'Room code is required' });
  
  const roomCode = code.toString().toUpperCase();
  const exists = !!rooms[roomCode];
  res.json({ exists });
});

// YouTube Search
app.get('/api/search', async (req, res) => {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: 'Search query is required' });

  try {
    const results = await yts(q.toString());
    const baseUrl = PUBLIC_BACKEND_URL;
    const videos = results.videos.slice(0, 10).map(v => ({
      url: `${baseUrl}/api/stream?url=${encodeURIComponent(v.url)}`,
      title: v.title,
      artist: v.author.name,
      duration: v.seconds,
      thumbnail: v.thumbnail || v.image
    }));
    res.json({ videos });
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Failed to search YouTube' });
  }
});

// Spotify URL Resolver
app.get('/api/spotify', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'Spotify URL is required' });

  try {
    const spotifyUrl = url.toString();
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`;
    const response = await axios.get(oembedUrl);
    const data = response.data;

    if (!data.title) {
      return res.status(400).json({ error: 'Could not extract metadata from Spotify URL' });
    }

    const title = data.title;
    let artist = '';
    
    if (data.description) {
      const desc = data.description;
      const parts = desc.split(' · ');
      if (parts.length > 0) {
        artist = parts[0];
      }
    }

    if (!artist && data.html) {
      const match = data.html.match(/by (.*?)$/);
      if (match) artist = match[1];
    }

    const searchQuery = `${title} ${artist} audio`;
    console.log(`Resolving Spotify link: "${title} - ${artist}" via YouTube search: "${searchQuery}"`);
    
    const searchResults = await yts(searchQuery);
    if (!searchResults.videos.length) {
      return res.status(404).json({ error: 'Could not find matching video on YouTube' });
    }

    // Return top 5 results as stream URLs (via /api/stream proxy) so AudioEngine handles playback
    // This ensures BT speaker (btAudio) also plays — YouTube iframe bypasses AudioEngine entirely
    const baseUrl = PUBLIC_BACKEND_URL;
    const videos = searchResults.videos.slice(0, 5).map(v => ({
      url: `${baseUrl}/api/stream?url=${encodeURIComponent(v.url)}`,
      title: v.title,
      artist: v.author.name,
      duration: v.seconds,
      thumbnail: v.thumbnail || v.image
    }));
    res.json({ videos });
  } catch (error) {
    console.error('Spotify resolve error:', error);
    res.status(500).json({ error: 'Failed to resolve Spotify track' });
  }
});

// YouTube Audio Stream Proxy
app.get('/api/stream', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'URL is required' });

  const videoUrl = url.toString();
  const ytRegex = /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\/.+$/;

  // Handle direct audio links (Proxying via Axios stream to prevent CORS blocking)
  if (!ytRegex.test(videoUrl)) {
    if (videoUrl.startsWith('http://') || videoUrl.startsWith('https://')) {
      try {
        console.log('Proxying direct audio stream:', videoUrl);
        const response = await axios({
          method: 'get',
          url: videoUrl,
          responseType: 'stream',
          headers: {
            'User-Agent': 'Mozilla/5.0'
          }
        });
        res.setHeader('Content-Type', response.headers['content-type'] || 'audio/mpeg');
        if (response.headers['content-length']) {
          res.setHeader('Content-Length', response.headers['content-length']);
        }
        response.data.pipe(res);
        return;
      } catch (err) {
        console.error('Direct audio stream proxy error:', err.message);
        return res.status(500).json({ error: 'Failed to proxy direct audio link: ' + err.message });
      }
    } else {
      return res.status(400).json({ error: 'Invalid stream URL' });
    }
  }

  try {
    // Check for local cookies file dynamically (for bypasses)
    const cookiesPath = path.join(__dirname, 'cookies.txt');
    const rootCookiesPath = path.join(__dirname, '../cookies.txt');
    const hasCookies = fs.existsSync(cookiesPath) || fs.existsSync(rootCookiesPath);
    const cookiesOption = hasCookies 
      ? { cookies: fs.existsSync(cookiesPath) ? cookiesPath : rootCookiesPath } 
      : {};

    const subprocess = youtubedl.exec(videoUrl, {
      // YouTube now uses an external JS challenge solver for many clients.
      // Render already provides Node, so explicitly enable it and allow the
      // official EJS scripts to be fetched when they are not bundled in the
      // yt-dlp binary. Without this, yt-dlp exits before writing any audio
      // and this endpoint incorrectly looks like a browser media failure.
      jsRuntimes: YTDLP_JS_RUNTIME,
      remoteComponents: YTDLP_REMOTE_COMPONENTS,

      // Never fall back to a video-only format: this endpoint is consumed by
      // an HTMLAudioElement and must receive an audio-capable container.
      // Prefer M4A for broad browser support, then WebM/Opus.
      format: 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio[acodec!=none]/best[acodec!=none]',
      output: '-',
      noPlaylist: true,
      ...cookiesOption
    });

    let streamFinished = false;
    let clientDisconnected = false;
    let audioStarted = false;
    let stderrOutput = '';
    let forceKillTimer;

    // youtube-dl-exec is both a ChildProcess and a thenable. Always consume
    // the thenable rejection; a client abort normally ends yt-dlp with
    // SIGTERM and must not become an unhandled promise rejection.
    void subprocess.catch(() => undefined);

    subprocess.stdout.on('data', (chunk) => {
      if (!audioStarted) {
        audioStarted = true;
        res.setHeader('Content-Type', detectAudioContentType(chunk));
        res.setHeader('Transfer-Encoding', 'chunked');
        res.setHeader('Accept-Ranges', 'none');
      }

      if (!res.destroyed && !res.writableEnded && !res.write(chunk)) {
        subprocess.stdout.pause();
        res.once('drain', () => subprocess.stdout.resume());
      }
    });

    subprocess.stdout.on('end', () => {
      if (audioStarted && !res.destroyed && !res.writableEnded) {
        res.end();
      }
    });

    subprocess.stderr.on('data', (data) => {
      const msg = data.toString();
      stderrOutput = `${stderrOutput}${msg}`.slice(-8000);
      if (msg.includes('ERROR')) {
        console.error('yt-dlp stderr error:', msg.trim());
      }
    });

    subprocess.on('error', (err) => {
      // SIGTERM after the response was closed is our intentional cleanup.
      if (clientDisconnected || streamFinished) return;

      console.error('yt-dlp process error:', err.message);
      if (!res.headersSent) {
        res.status(502).send('Unable to read YouTube audio');
      } else if (!res.destroyed) {
        res.destroy(err);
      }
    });

    subprocess.on('close', (code, signal) => {
      if (forceKillTimer) clearTimeout(forceKillTimer);

      if (clientDisconnected || streamFinished) return;

      if (code !== 0) {
        const details = signal ? `terminated by ${signal}` : `exited with code ${code}`;
        console.error(`yt-dlp ${details}${stderrOutput.trim() ? `: ${stderrOutput.trim()}` : ''}`);
        if (!res.headersSent && !res.destroyed) {
          res.status(502).send('Unable to read YouTube audio');
        } else if (!audioStarted) {
          // The process error handler may already have sent the 502 body.
          // Do not destroy that response and turn it back into an empty 200.
          return;
        } else if (!res.destroyed) {
          res.destroy(new Error(`yt-dlp ${details}`));
        }
      } else if (!audioStarted && !res.headersSent && !res.destroyed) {
        console.error('yt-dlp returned no audio data');
        res.status(502).json({ error: 'YouTube returned no playable audio' });
      }
    });

    // The request's `close` event can fire while a response is still being
    // prepared. Use the response lifecycle instead, otherwise a normal
    // request transition can kill a healthy yt-dlp process prematurely.
    res.on('close', () => {
      if (res.writableFinished || streamFinished) return;

      clientDisconnected = true;
      if (subprocess.exitCode === null && subprocess.signalCode === null) {
        subprocess.kill('SIGTERM');
        forceKillTimer = setTimeout(() => {
          if (subprocess.exitCode === null && subprocess.signalCode === null) {
            subprocess.kill('SIGKILL');
          }
        }, 5000);
        forceKillTimer.unref?.();
      }
    });

    res.on('finish', () => {
      streamFinished = true;
    });
  } catch (error) {
    console.error('Stream error:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to stream audio' });
    }
  }
});

// Upgrade HTTP to WS
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;

  if (pathname === '/socket') {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
});

function generateRoomCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

wss.on('connection', (ws, request) => {
  const clientIp = request.headers['x-forwarded-for'] || request.socket.remoteAddress;
  let currentRoomCode = null;
  let deviceId = Math.random().toString(36).substring(2, 9);
  let isHost = false;

  // Store in active clients list
  clients.set(deviceId, {
    ws,
    id: deviceId,
    ip: clientIp,
    deviceName: 'Speaker Device',
    discoverable: false,
    roomCode: null,
    isHost: false,
    ping: 0,
    channel: 'all'
  });

  // Send initial message
  ws.send(JSON.stringify({ type: 'connected', deviceId }));

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      const myClient = clients.get(deviceId);
      if (!myClient) return;
      
      switch (data.type) {
        // Register client as discoverable (Bluetooth Emulation Pairing mode)
        case 'register_discoverable': {
          myClient.deviceName = data.deviceName || myClient.deviceName;
          myClient.discoverable = data.discoverable;
          console.log(`Device discoverable update: ${myClient.deviceName} (${deviceId}) -> ${data.discoverable}`);
          break;
        }

        // Scan for discoverable devices — same IP (Wi-Fi) OR same subnet (handles BT tethering/hotspot)
        case 'scan_devices': {
          const nearby = [];
          const mySubnet = myClient.ip ? myClient.ip.toString().split('.').slice(0, 3).join('.') : null;

          clients.forEach((client, id) => {
            if (id === deviceId || !client.discoverable || client.roomCode) return;

            const sameIp = client.ip === myClient.ip;
            const clientSubnet = client.ip ? client.ip.toString().split('.').slice(0, 3).join('.') : null;
            const sameSubnet = mySubnet && clientSubnet && mySubnet === clientSubnet;

            if (sameIp || sameSubnet) {
              nearby.push({ id: client.id, deviceName: client.deviceName });
            }
          });

          ws.send(JSON.stringify({ type: 'scan_results', devices: nearby }));
          break;
        }

        // Host requests pairing with receiver
        case 'pair_request': {
          const target = clients.get(data.targetId);
          if (target && target.discoverable) {
            target.ws.send(JSON.stringify({
              type: 'pair_request',
              hostId: deviceId,
              hostName: data.hostName || 'AuraSync Host'
            }));
          }
          break;
        }

        // Receiver responds to pairing consent
        case 'pair_response': {
          const hostClient = clients.get(data.hostId);
          const receiverClient = myClient;

          if (hostClient && receiverClient) {
            if (data.accepted) {
              // Ensure host has a room
              let code = hostClient.roomCode;
              if (!code) {
                code = generateRoomCode();
                while (rooms[code]) {
                  code = generateRoomCode();
                }
                rooms[code] = {
                  host: hostClient.ws,
                  receivers: [],
                  state: {
                    playing: false,
                    currentTime: 0,
                    lastUpdated: Date.now(),
                    track: null
                  }
                };
                hostClient.roomCode = code;
                hostClient.isHost = true;
                
                // Let host know their room has been created
                hostClient.ws.send(JSON.stringify({ type: 'room_created', code }));
              }

              const room = rooms[code];

              // Add receiver as a speaker in host's room
              const receiver = {
                id: receiverClient.id,
                ws: receiverClient.ws,
                deviceName: receiverClient.deviceName,
                channel: receiverClient.channel || 'all',
                ping: 0
              };

              room.receivers.push(receiver);
              receiverClient.roomCode = code;
              receiverClient.isHost = false;
              receiverClient.discoverable = false; // Pairing success disables advertising

              currentRoomCode = code;
              isHost = false;

              // Notify receiver of connection and room state
              receiverClient.ws.send(JSON.stringify({ 
                type: 'room_joined', 
                code, 
                state: room.state,
                channel: receiver.channel
              }));

              // Notify host
              hostClient.ws.send(JSON.stringify({
                type: 'device_connected',
                deviceId: receiverClient.id,
                deviceName: receiverClient.deviceName,
                channel: receiver.channel
              }));

              // Pairing visual success messages
              hostClient.ws.send(JSON.stringify({ type: 'pair_success', deviceId: receiverClient.id, deviceName: receiverClient.deviceName }));
              receiverClient.ws.send(JSON.stringify({ type: 'pair_success', hostName: hostClient.deviceName }));

              console.log(`Paired ${receiverClient.deviceName} to Room ${code} via Wi-Fi IP sync`);
            } else {
              // Notify host of declination
              hostClient.ws.send(JSON.stringify({
                type: 'pair_declined',
                deviceId: receiverClient.id,
                deviceName: receiverClient.deviceName
              }));
            }
          }
          break;
        }

        // Room Control Actions (Legacy room codes still work alongside IP scanning!)
        case 'create_room': {
          let code = generateRoomCode();
          while (rooms[code]) {
            code = generateRoomCode();
          }

          rooms[code] = {
            host: ws,
            receivers: [],
            state: {
              playing: false,
              currentTime: 0,
              lastUpdated: Date.now(),
              track: null
            }
          };

          currentRoomCode = code;
          isHost = true;
          myClient.roomCode = code;
          myClient.isHost = true;

          ws.send(JSON.stringify({ type: 'room_created', code }));
          break;
        }

        case 'join_room': {
          const code = data.code.toUpperCase();
          const room = rooms[code];

          if (!room) {
            ws.send(JSON.stringify({ type: 'error', message: 'Room not found' }));
            return;
          }

          currentRoomCode = code;
          isHost = false;
          myClient.roomCode = code;
          myClient.isHost = false;

          const receiver = {
            id: deviceId,
            ws,
            deviceName: data.deviceName || `Device ${deviceId}`,
            channel: data.channel || 'all',
            ping: 0
          };

          room.receivers.push(receiver);
          
          ws.send(JSON.stringify({ 
            type: 'room_joined', 
            code, 
            state: room.state,
            channel: receiver.channel
          }));

          if (room.host) {
            room.host.send(JSON.stringify({
              type: 'device_connected',
              deviceId,
              deviceName: receiver.deviceName,
              channel: receiver.channel
            }));
          }
          break;
        }

        case 'ping': {
          ws.send(JSON.stringify({ 
            type: 'pong', 
            clientTimestamp: data.timestamp, 
            serverTimestamp: Date.now() 
          }));
          break;
        }

        case 'update_ping': {
          if (!myClient.roomCode) return;
          const room = rooms[myClient.roomCode];
          if (!room) return;

          if (myClient.isHost) {
            // Keep host ping
          } else {
            const rx = room.receivers.find(r => r.id === deviceId);
            if (rx) {
              rx.ping = data.ping;
              if (room.host) {
                room.host.send(JSON.stringify({
                  type: 'device_ping_update',
                  deviceId,
                  ping: data.ping
                }));
              }
            }
          }
          break;
        }

        case 'select_track': {
          if (!myClient.roomCode || !myClient.isHost) return;
          const room = rooms[myClient.roomCode];
          if (!room) return;

          room.state.track = data.track;
          room.state.playing = false;
          room.state.currentTime = 0;
          room.state.lastUpdated = Date.now();

          const broadcastMsg = JSON.stringify({
            type: 'track_selected',
            track: data.track
          });

          if (room.host) room.host.send(broadcastMsg);
          room.receivers.forEach(rx => rx.ws.send(broadcastMsg));
          break;
        }

        case 'play': {
          if (!myClient.roomCode || !myClient.isHost) return;
          const room = rooms[myClient.roomCode];
          if (!room) return;

          room.state.playing = true;
          room.state.currentTime = data.currentTime;
          room.state.lastUpdated = Date.now();

          const broadcastMsg = JSON.stringify({
            type: 'play',
            currentTime: data.currentTime,
            serverTimestamp: room.state.lastUpdated,
            triggerDelay: 250
          });

          if (room.host) room.host.send(broadcastMsg);
          room.receivers.forEach(rx => rx.ws.send(broadcastMsg));
          break;
        }

        case 'pause': {
          if (!myClient.roomCode || !myClient.isHost) return;
          const room = rooms[myClient.roomCode];
          if (!room) return;

          room.state.playing = false;
          room.state.currentTime = data.currentTime;
          room.state.lastUpdated = Date.now();

          const broadcastMsg = JSON.stringify({
            type: 'pause',
            currentTime: data.currentTime
          });

          if (room.host) room.host.send(broadcastMsg);
          room.receivers.forEach(rx => rx.ws.send(broadcastMsg));
          break;
        }

        case 'seek': {
          if (!myClient.roomCode || !myClient.isHost) return;
          const room = rooms[myClient.roomCode];
          if (!room) return;

          room.state.currentTime = data.currentTime;
          room.state.lastUpdated = Date.now();

          const broadcastMsg = JSON.stringify({
            type: 'seek',
            currentTime: data.currentTime,
            serverTimestamp: room.state.lastUpdated
          });

          if (room.host) room.host.send(broadcastMsg);
          room.receivers.forEach(rx => rx.ws.send(broadcastMsg));
          break;
        }

        case 'change_channel': {
          if (!myClient.roomCode) return;
          const room = rooms[myClient.roomCode];
          if (!room) return;

          let targetId = data.deviceId || deviceId;
          const rx = room.receivers.find(r => r.id === targetId);
          if (rx) {
            rx.channel = data.channel;
            rx.ws.send(JSON.stringify({ type: 'channel_updated', channel: data.channel }));
            
            if (room.host) {
              room.host.send(JSON.stringify({
                type: 'device_channel_updated',
                deviceId: targetId,
                channel: data.channel
              }));
            }
          }
          break;
        }

        case 'test_channel': {
          if (!myClient.roomCode || !myClient.isHost) return;
          const room = rooms[myClient.roomCode];
          if (!room) return;

          const rx = room.receivers.find(r => r.id === data.deviceId);
          if (rx) {
            rx.ws.send(JSON.stringify({ type: 'play_test_tone' }));
          }
          break;
        }
      }
    } catch (error) {
      console.error('Error handling WebSocket message:', error);
    }
  });

  ws.on('close', () => {
    const myClient = clients.get(deviceId);
    if (!myClient) return;
    
    const code = myClient.roomCode;
    if (code) {
      const room = rooms[code];
      if (room) {
        if (myClient.isHost) {
          const disconnectMsg = JSON.stringify({ type: 'host_disconnected' });
          room.receivers.forEach(rx => {
            rx.ws.send(disconnectMsg);
            rx.ws.close();
          });
          delete rooms[code];
        } else {
          room.receivers = room.receivers.filter(rx => rx.id !== deviceId);
          if (room.host) {
            room.host.send(JSON.stringify({
              type: 'device_disconnected',
              deviceId
            }));
          }
        }
      }
    }

    clients.delete(deviceId);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
