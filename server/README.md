# EntreNós Video Signaling

Servidor WebSocket de sinalização WebRTC. Não utiliza banco de dados nem persiste salas, mensagens ou dados de chamadas.

## Variáveis de ambiente

- `SUPABASE_URL`: URL do projeto Supabase usado pelo login.
- `SUPABASE_PUBLISHABLE_KEY`: chave publicável do Supabase.
- `PORT`: definida automaticamente pelo Render.

## Render

- Root Directory: `server`
- Runtime: Node
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`

Depois de publicar, configure `VITE_SIGNALING_URL` no serviço do frontend com o endereço WebSocket do serviço, por exemplo `wss://nome-do-servico.onrender.com/ws`.
