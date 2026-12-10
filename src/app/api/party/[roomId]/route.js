export const runtime = 'nodejs';

const parties = globalThis.__streamVaultParties || new Map();
globalThis.__streamVaultParties = parties;
const PARTY_TTL_MS = 4 * 60 * 60 * 1000;

function cleanupParties() {
  const now = Date.now();
  for (const [id, room] of parties.entries()) {
    if (now - room.lastActive > PARTY_TTL_MS && room.clients.size === 0) {
      parties.delete(id);
    }
  }
}

function getOrCreateRoom(roomId) {
  cleanupParties();
  let room = parties.get(roomId);
  if (!room) {
    room = {
      roomId,
      mediaUrl: '',
      title: '',
      epIndex: 0,
      playing: false,
      currentTime: 0,
      updatedAt: Date.now(),
      lastActive: Date.now(),
      senderId: '',
      action: 'init',
      clients: new Set(),
    };
    parties.set(roomId, room);
  }
  return room;
}

function serializeRoom(room) {
  return {
    roomId: room.roomId,
    mediaUrl: room.mediaUrl,
    title: room.title,
    epIndex: room.epIndex,
    playing: room.playing,
    currentTime: room.currentTime,
    updatedAt: room.updatedAt,
    senderId: room.senderId,
    action: room.action,
    viewers: room.clients.size,
  };
}

function broadcast(room) {
  const payload = `data: ${JSON.stringify(serializeRoom(room))}\n\n`;
  for (const send of room.clients) {
    try {
      send(payload);
    } catch {
      room.clients.delete(send);
    }
  }
}

export async function GET(request, context) {
  const params = await context.params;
  const roomId = (params?.roomId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  if (!roomId) {
    return new Response('Invalid roomId', { status: 400 });
  }

  const room = getOrCreateRoom(roomId);
  const encoder = new TextEncoder();
  let clientSend = null;
  let hb = null;

  const stream = new ReadableStream({
    start(controller) {
      clientSend = (text) => controller.enqueue(encoder.encode(text));
      room.clients.add(clientSend);
      room.lastActive = Date.now();
      clientSend(`data: ${JSON.stringify(serializeRoom(room))}\n\n`);
      broadcast(room);

      hb = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': ping\n\n'));
        } catch {
          clearInterval(hb);
        }
      }, 20000);

      request.signal?.addEventListener('abort', () => {
        clearInterval(hb);
        if (clientSend) room.clients.delete(clientSend);
        broadcast(room);
      });
    },
    cancel() {
      clearInterval(hb);
      if (clientSend) room.clients.delete(clientSend);
      broadcast(room);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}

export async function POST(request, context) {
  const params = await context.params;
  const roomId = (params?.roomId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  if (!roomId) {
    return Response.json({ error: 'Invalid roomId' }, { status: 400 });
  }

  try {
    const body = await request.json();
    const room = getOrCreateRoom(roomId);
    if (typeof body.mediaUrl === 'string' && body.mediaUrl) room.mediaUrl = body.mediaUrl;
    if (typeof body.title === 'string') room.title = body.title;
    if (typeof body.epIndex === 'number') room.epIndex = body.epIndex;
    if (typeof body.playing === 'boolean') room.playing = body.playing;
    if (typeof body.currentTime === 'number' && Number.isFinite(body.currentTime)) {
      room.currentTime = body.currentTime;
    }
    room.senderId = String(body.senderId || '');
    room.action = String(body.action || 'sync');
    room.updatedAt = Date.now();
    room.lastActive = Date.now();

    broadcast(room);
    return Response.json(serializeRoom(room));
  } catch {
    return Response.json({ error: 'Invalid Watch Party payload' }, { status: 400 });
  }
}
