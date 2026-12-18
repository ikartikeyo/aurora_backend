import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import yts from 'yt-search';
import axios from 'axios';
import cors from 'cors';
import fs from 'fs';
import Innertube, { Platform, UniversalCache } from 'youtubei.js';
import Jinter from 'jintr';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

const PORT = process.env.PORT || 3001;
const PUBLIC_BACKEND_URL = (process.env.PUBLIC_BACKEND_URL || 'https://aurora-backend-uh5v.onrender.com').replace(/\/$/, '');
const YOUTUBE_CLIENT_TYPE = 'ANDROID_VR';
const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;

// youtubei.js needs a JavaScript interpreter for YouTube's signed URLs. Jinter
// evaluates only the extracted player functions and does not expose Node's
// globals, filesystem, or process APIs to the downloaded player script.
Platform.shim.eval = async (data, env) => {
  const interpreter = new Jinter();
  const exported = interpreter.evaluate(data.output) || {};
  const result = {};

  if (typeof env.sig === 'string' && typeof exported.sigFunction === 'function') {
    result.sig = exported.sigFunction(env.sig);
  }
  if (typeof env.n === 'string' && typeof exported.nFunction === 'function') {
    result.n = exported.nFunction(env.n);
  }

  return result;
};

let youtubeClientPromise;
const streamUrlCache = new Map();

function getYoutubeClient() {
  if (!youtubeClientPromise) {
    youtubeClientPromise = Innertube.create({
      cache: new UniversalCache(true),
      client_type: YOUTUBE_CLIENT_TYPE,
      enable_session_cache: true
    }).catch((error) => {
      youtubeClientPromise = undefined;
      throw error;
    });
  }
  return youtubeClientPromise;
}

function extractYouTubeVideoId(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
  let videoId = null;

  if (hostname === 'youtu.be') {
    videoId = parsed.pathname.split('/').filter(Boolean)[0] || null;
  } else if (hostname === 'youtube.com' || hostname === 'm.youtube.com' || hostname === 'music.youtube.com') {
    if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v');
    } else if (/^\/(shorts|live|embed)\//.test(parsed.pathname)) {
      videoId = parsed.pathname.split('/').filter(Boolean)[1] || null;
    }
  }

  return videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId) ? videoId : null;
}

function isSafePublicUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) return false;
  if (hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0') return false;
  if (/^(10|127)\./.test(hostname)) return false;
  if (/^192\.168\./.test(hostname) || /^169\.254\./.test(hostname)) return false;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)) return false;
  if (hostname.endsWith('.internal') || hostname.endsWith('.local')) return false;
  return true;
}

async function resolveYouTubeAudio(videoId) {
  const cached = streamUrlCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const client = await getYoutubeClient();
  let format;
  try {
    format = await client.getStreamingData(videoId, {
      type: 'audio',
      format: 'mp4',
      quality: 'best'
    });
  } catch {
    // A small number of uploads expose only WebM/Opus audio.
    format = await client.getStreamingData(videoId, {
      type: 'audio',
      format: 'any',
      quality: 'best'
    });
  }

  if (!format?.url || !format.has_audio || format.has_video) {
    throw new Error('YouTube did not return a playable audio format');
  }

  const resolved = {
    url: format.url,
    contentType: format.mime_type.split(';')[0] || 'audio/mp4',
    contentLength: format.content_length,
    expiresAt: Date.now() + STREAM_CACHE_TTL_MS
  };
  streamUrlCache.set(videoId, resolved);
  return resolved;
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

  const sourceUrl = url.toString();
  const videoId = extractYouTubeVideoId(sourceUrl);

  if (!videoId) {
    if (!isSafePublicUrl(sourceUrl)) {
      return res.status(400).json({ error: 'Only public HTTPS media URLs are supported' });
    }

    try {
      const response = await axios({
        method: 'get',
        url: sourceUrl,
        responseType: 'stream',
        maxRedirects: 0,
        validateStatus: status => status >= 200 && status < 300,
        headers: {
          'Accept': 'audio/*,*/*;q=0.8',
          'User-Agent': 'Mozilla/5.0',
          ...(req.headers.range ? { Range: req.headers.range } : {})
        }
      });

      res.status(response.status);
      res.setHeader('Content-Type', response.headers['content-type'] || 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (response.headers['content-length']) res.setHeader('Content-Length', response.headers['content-length']);
      if (response.headers['content-range']) res.setHeader('Content-Range', response.headers['content-range']);
      if (response.headers['accept-ranges']) res.setHeader('Accept-Ranges', response.headers['accept-ranges']);

      res.on('close', () => response.data.destroy());
      response.data.on('error', error => {
        if (!res.destroyed) res.destroy(error);
      });
      response.data.pipe(res);
      return;
    } catch (error) {
      console.error('Direct audio stream proxy error:', error.message);
      return res.status(502).json({ error: 'Unable to read the external audio stream' });
    }
  }

  try {
    let resolved = await resolveYouTubeAudio(videoId);
    let response;

    const requestUpstream = () => axios({
      method: 'get',
      url: resolved.url,
      responseType: 'stream',
      maxRedirects: 0,
      validateStatus: status => status >= 200 && status < 300,
      headers: {
        'Accept': 'audio/mp4,audio/webm,audio/*;q=0.8',
        'User-Agent': 'Mozilla/5.0',
        ...(req.headers.range ? { Range: req.headers.range } : {})
      }
    });

    try {
      response = await requestUpstream();
    } catch (error) {
      if ([401, 403, 410].includes(error.response?.status)) {
        streamUrlCache.delete(videoId);
        resolved = await resolveYouTubeAudio(videoId);
        response = await requestUpstream();
      } else {
        throw error;
      }
    }

    res.status(response.status);
    res.setHeader('Content-Type', resolved.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', response.headers['accept-ranges'] || 'bytes');
    if (response.headers['content-length']) res.setHeader('Content-Length', response.headers['content-length']);
    if (response.headers['content-range']) res.setHeader('Content-Range', response.headers['content-range']);

    res.on('close', () => response.data.destroy());
    response.data.on('error', error => {
      if (!res.destroyed) res.destroy(error);
    });
    response.data.pipe(res);
  } catch (error) {
    console.error(`YouTube audio stream error for ${videoId}:`, error.message);
    if (!res.headersSent) {
      res.status(502).json({ error: 'Unable to resolve a playable YouTube audio stream' });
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
