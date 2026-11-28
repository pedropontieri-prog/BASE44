import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const port = Number(process.env.PORT || 10000);
const supabaseUrl = process.env.SUPABASE_URL;
const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
const rooms = new Map();

const server = http.createServer((request, response) => {
  if (request.url === '/health' || request.url === '/') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      status: 'ok',
      service: 'entrenos-video-signaling',
      activeRooms: rooms.size,
    }));
    return;
  }

  response.writeHead(404);
  response.end('Not found');
});

const webSocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: 64 * 1024,
});

server.on('upgrade', (request, socket, head) => {
  const requestUrl = new URL(request.url, 'http://localhost');

  if (requestUrl.pathname !== '/ws') {
    socket.destroy();
    return;
  }

  webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
    webSocketServer.emit('connection', webSocket, request);
  });
});

function send(webSocket, payload) {
  if (webSocket.readyState === WebSocket.OPEN) {
    webSocket.send(JSON.stringify(payload));
  }
}

function roomParticipants(roomId) {
  return rooms.get(roomId) || new Set();
}

function publishPresence(roomId) {
  const participants = [...roomParticipants(roomId)];
  const users = participants.map((participant) => ({
    seat: participant.seat,
    role: participant.role,
  }));

  for (const participant of participants) {
    send(participant, {
      roomEvent: 'presence',
      users,
    });
  }

  if (participants.length === 0) {
    rooms.delete(roomId);
  }
}

async function validateAccessToken(token) {
  if (!supabaseUrl || !supabasePublishableKey) {
    throw new Error('O servidor não está configurado para validar sessões.');
  }

  const response = await fetch(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
    headers: {
      apikey: supabasePublishableKey,
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    throw new Error('Sua sessão não é válida. Entre novamente.');
  }

  return response.json();
}

async function validateAppointmentAccess(token, user, roomId, role) {
  const baseUrl = supabaseUrl.replace(/\/$/, '');
  const headers = {
    apikey: supabasePublishableKey,
    Authorization: `Bearer ${token}`,
  };

  const appointmentUrl = new URL(`${baseUrl}/rest/v1/appointments`);
  appointmentUrl.searchParams.set('select', 'id,patient_id,psychologist_id,status,mode');
  appointmentUrl.searchParams.set('id', `eq.${roomId}`);

  const appointmentResponse = await fetch(appointmentUrl, { headers });

  if (!appointmentResponse.ok) {
    throw new Error('Não foi possível validar o agendamento. Verifique as permissões do banco.');
  }

  const appointments = await appointmentResponse.json();
  const appointment = appointments[0];

  if (!appointment) {
    throw new Error('Consulta não encontrada ou sem permissão de acesso.');
  }

  let allowed = false;

  if (role === 'patient') {
    allowed = appointment.patient_id === user.id;
  } else {
    const psychologistUrl = new URL(`${baseUrl}/rest/v1/psychologists`);
    psychologistUrl.searchParams.set('select', 'id');
    psychologistUrl.searchParams.set('user_id', `eq.${user.id}`);

    const psychologistResponse = await fetch(psychologistUrl, { headers });

    if (!psychologistResponse.ok) {
      throw new Error('Não foi possível validar o perfil profissional.');
    }

    const psychologists = await psychologistResponse.json();
    allowed = psychologists.some((psychologist) => psychologist.id === appointment.psychologist_id);
  }

  if (!allowed) {
    throw new Error('Esta consulta não pertence à sua conta.');
  }

  if (['cancelled', 'canceled', 'completed', 'no_show'].includes(String(appointment.status || '').toLowerCase())) {
    throw new Error('Esta consulta não está disponível para videochamada.');
  }

  if (!['online', 'video', 'videochamada', 'video_call', 'video-call'].includes(String(appointment.mode || '').toLowerCase())) {
    throw new Error('Esta consulta não foi agendada como atendimento on-line.');
  }

  return appointment;
}

webSocketServer.on('connection', (webSocket) => {
  let authenticated = false;
  let authTimeout;

  authTimeout = setTimeout(() => {
    if (!authenticated) {
      send(webSocket, {
        type: 'error',
        message: 'Autenticação da sala não recebida.',
      });
      webSocket.close(4401, 'Authentication required');
    }
  }, 8000);

  webSocket.on('message', async (rawMessage) => {
    let message;

    try {
      message = JSON.parse(rawMessage.toString());
    } catch (_) {
      send(webSocket, {
        type: 'error',
        message: 'Mensagem inválida.',
      });
      return;
    }

    if (!authenticated) {
      if (message.type !== 'auth') {
        send(webSocket, {
          type: 'error',
          message: 'Autentique-se para entrar na sala.',
        });
        webSocket.close(4401, 'Authentication required');
        return;
      }

      try {
        const authenticatedUser = await validateAccessToken(message.token);

        const roomId = String(message.roomId || '').trim();
        const role = String(message.role || '').trim().toLowerCase();

        if (!roomId || roomId.length > 180) {
          throw new Error('Identificador de sala inválido.');
        }

        if (!['patient', 'psychologist'].includes(role)) {
          throw new Error('Tipo de participante inválido.');
        }

        await validateAppointmentAccess(message.token, authenticatedUser, roomId, role);

        const participants = roomParticipants(roomId);
        const seat = role === 'patient' ? 0 : 1;

        if (participants.size >= 2) {
          throw new Error('Esta sala já está com os dois participantes.');
        }

        if ([...participants].some((participant) => participant.seat === seat)) {
          throw new Error('Já existe um participante deste tipo nesta sala.');
        }

        if ([...participants].some((participant) => participant.userId === authenticatedUser.id)) {
          throw new Error('A mesma conta não pode ocupar os dois lugares da chamada.');
        }

        webSocket.roomId = roomId;
        webSocket.role = role;
        webSocket.seat = seat;
        webSocket.userId = authenticatedUser.id;
        participants.add(webSocket);
        rooms.set(roomId, participants);
        authenticated = true;
        clearTimeout(authTimeout);

        send(webSocket, {
          type: 'ready',
          seat,
        });

        publishPresence(roomId);
      } catch (error) {
        send(webSocket, {
          type: 'error',
          message: error.message || 'Não foi possível autenticar a sala.',
        });
        webSocket.close(4403, 'Room access denied');
      }

      return;
    }

    const roomId = webSocket.roomId;
    const participants = roomParticipants(roomId);

    if (message.roomEvent === 'signal') {
      for (const participant of participants) {
        if (participant === webSocket) {
          continue;
        }

        const signal = message.data || {};
        if (signal.toSeat !== undefined && signal.toSeat !== participant.seat) {
          continue;
        }

        send(participant, {
          roomEvent: 'signal',
          data: signal,
        });
      }

      return;
    }

    if (message.roomEvent === 'chat') {
      const text = String(message.message?.text || '').trim();

      if (!text || text.length > 2000) {
        return;
      }

      const chatMessage = {
        id: String(message.message?.id || `${Date.now()}-${Math.random()}`),
        text,
        role: webSocket.role,
        seat: webSocket.seat,
        time: new Date().toISOString(),
      };

      for (const participant of participants) {
        send(participant, {
          roomEvent: 'chat',
          message: chatMessage,
        });
      }
    }
  });

  webSocket.on('close', () => {
    clearTimeout(authTimeout);

    if (!webSocket.roomId) {
      return;
    }

    const participants = roomParticipants(webSocket.roomId);
    participants.delete(webSocket);
    publishPresence(webSocket.roomId);
  });

  webSocket.on('error', () => {
    webSocket.close();
  });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`Video signaling server listening on port ${port}`);
});
