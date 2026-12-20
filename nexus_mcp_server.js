
/**
 * Nexus Studio - Servidor MCP v2 (HTTP + WebSocket + Stdio)
 * Versão limpa, completa e verificada com todas as 32 ferramentas.
 * Compatível com: Render / Railway / Termux / PC (Node.js >= 18)
 */

const { WebSocketServer } = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const PORT = Number(process.env.PORT || process.env.NEXUS_WS_PORT || 8765);
const STATE_FILE = path.join(__dirname, 'nexus_scene_state.json');

let activeEngineSocket = null;
let requestCounter = 0;
const pendingRequests = new Map();
let lastSyncedState = { nodes: [], script: '', settings: {}, snapshots: [], chatMessages: [] };

// Carrega backup em disco se já existir
try {
    if (fs.existsSync(STATE_FILE)) {
        const loaded = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        lastSyncedState = Object.assign({ nodes: [], script: '', settings: {}, snapshots: [], chatMessages: [] }, loaded);
    }
} catch {
    lastSyncedState = { nodes: [], script: '', settings: {}, snapshots: [], chatMessages: [] };
}

function saveStateToDisk(state) {
    try {
        lastSyncedState = {
            ...lastSyncedState,
            ...state,
            chatMessages: Array.isArray(state.chatMessages) ? state.chatMessages : (lastSyncedState.chatMessages || []),
            updatedAt: Date.now()
        };
        fs.writeFileSync(STATE_FILE, JSON.stringify(lastSyncedState, null, 2));
    } catch (err) {
        console.error('[Nexus MCP] Erro ao salvar backup em disco:', err.message);
    }
}

// Lista completa das 32 ferramentas MCP
const MCP_TOOLS = [
    {
        name: 'list_nodes',
        description: 'Lista todos os nodes da cena atual com esquema consistente (id, name, type, parentId, x, y, width, height, color, text, group, rotation, opacity, spriteUrl, visible).',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'get_node',
        description: 'Obtém os detalhes de um node específico pelo ID.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'ID do node' } },
            required: ['id']
        }
    },
    {
        name: 'create_node',
        description: 'Cria um novo node na cena (ex: CharacterBody2D, StaticBody2D, Area2D, Sprite2D, Label, Button, Camera2D, CPUParticles2D, AudioStreamPlayer, Timer, Light2D, TileMap).',
        inputSchema: {
            type: 'object',
            properties: {
                type: { type: 'string', description: 'Tipo do node estilo Godot 4' },
                name: { type: 'string', description: 'Nome do node' },
                x: { type: 'number', description: 'Posição X' },
                y: { type: 'number', description: 'Posição Y' },
                width: { type: 'number', description: 'Largura' },
                height: { type: 'number', description: 'Altura' },
                color: { type: 'string', description: 'Cor hexadecimal' },
                text: { type: 'string', description: 'Texto (para Label/Button)' },
                group: { type: 'string', description: 'Grupo/tag (ex: coin, enemy, ground)' },
                parentId: { type: 'string', description: 'ID do node pai' }
            }
        }
    },
    {
        name: 'update_node',
        description: 'Atualiza propriedades de um node existente na cena. Propriedades aceitas: name, x, y, width, height, color, text, group, rotation, opacity, parentId, spriteUrl, visible.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'ID do node' },
                props: { type: 'object', description: 'Propriedades: name, x, y, width, height, color, text, group, rotation, opacity, parentId, spriteUrl, visible' }
            },
            required: ['id', 'props']
        }
    },
    {
        name: 'delete_node',
        description: 'Exclui um node da cena pelo ID.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'ID do node' } },
            required: ['id']
        }
    },
    {
        name: 'duplicate_node',
        description: 'Duplica um node existente deslocando a cópia para não ficar sobreposta.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'ID do node original' } },
            required: ['id']
        }
    },
    {
        name: 'clear_scene',
        description: 'Remove todos os nodes da cena exceto a raiz (node_main). Cria snapshot automático antes.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'set_parent',
        description: 'Define o node pai (parentId) para criar hierarquia de nodes.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: { type: 'string', description: 'ID do node filho' },
                parentId: { type: 'string', description: 'ID do node pai (ou vazio para raiz)' }
            },
            required: ['nodeId']
        }
    },
    {
        name: 'move_node',
        description: 'Move um node para novas coordenadas (x, y) e/ou novo pai (parentId).',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: { type: 'string', description: 'ID do node' },
                x: { type: 'number', description: 'Nova posição X' },
                y: { type: 'number', description: 'Nova posição Y' },
                parentId: { type: 'string', description: 'Novo parentId' }
            },
            required: ['nodeId']
        }
    },
    {
        name: 'new_scene',
        description: 'Cria uma nova cena a partir de um template: platformer, topdown ou empty. Cria snapshot automático antes.',
        inputSchema: {
            type: 'object',
            properties: {
                template: { type: 'string', description: 'Template: platformer, topdown ou empty' }
            }
        }
    },
    {
        name: 'batch_create_nodes',
        description: 'Cria vários nodes de uma só vez (ideal para montar fases inteiras). Cria snapshot automático antes.',
        inputSchema: {
            type: 'object',
            properties: {
                nodes: { type: 'array', description: 'Lista de objetos de node para criar' }
            },
            required: ['nodes']
        }
    },
    {
        name: 'batch_update_nodes',
        description: 'Atualiza vários nodes de uma vez. Cria snapshot automático antes.',
        inputSchema: {
            type: 'object',
            properties: {
                updates: { type: 'array', description: 'Lista de { id, props }' }
            },
            required: ['updates']
        }
    },
    {
        name: 'batch_delete_nodes',
        description: 'Exclui vários nodes de uma vez pelos IDs. Cria snapshot automático antes.',
        inputSchema: {
            type: 'object',
            properties: {
                ids: { type: 'array', description: 'Lista de IDs' }
            },
            required: ['ids']
        }
    },
    {
        name: 'read_script',
        description: 'Lê o script atual (res://player.gd). IMPORTANTE: apesar da extensão .gd, ele executa JavaScript real no loop de jogo com as variáveis player, keys e NexusGame.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'write_script',
        description: 'Atualiza o script (res://player.gd). IMPORTANTE: apesar da extensão .gd, executa JavaScript real no Play (ex: if (keys["ArrowRight"]) player.x += 2; NexusGame.addScore(1);).',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: 'Código JavaScript executado no loop do jogo' }
            },
            required: ['content']
        }
    },
    {
        name: 'run_game',
        description: 'Inicia a execução (Play) do jogo na engine e retorna o estado inicial.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'stop_game',
        description: 'Para a execução (Stop) do jogo e retorna o placar final.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'get_game_state',
        description: 'Retorna o estado atual do jogo (isRunning, score, player, activeParticles, totalNodes, settings).',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'get_logs',
        description: 'Lê os últimos logs do console Output da engine.',
        inputSchema: {
            type: 'object',
            properties: { limit: { type: 'number', description: 'Quantidade máxima de logs' } }
        }
    },
    {
        name: 'set_project_settings',
        description: 'Atualiza configurações do projeto (bgColor, gridSize, playerSpeed, gravity).',
        inputSchema: {
            type: 'object',
            properties: {
                bgColor: { type: 'string' },
                gridSize: { type: 'number' },
                playerSpeed: { type: 'number' },
                gravity: { type: 'boolean' }
            }
        }
    },
    {
        name: 'export_game_html',
        description: 'Dispara a exportação do jogo pronto como arquivo HTML na engine.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'draw_sprite_pixel',
        description: 'Desenha pixel art em PNG e aplica diretamente em um node (padrão 16x16, suporta 32x32 ou 64x64).',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: { type: 'string', description: 'ID do node alvo' },
                size: { type: 'number', description: 'Tamanho do sprite em px (padrão 16)' },
                pixels: { type: 'array', description: 'Lista de pixels { x, y, color }' }
            },
            required: ['nodeId', 'pixels']
        }
    },
    {
        name: 'screenshot',
        description: 'Captura um screenshot PNG (dataUrl base64) do viewport 2D atual.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'play_sound',
        description: 'Toca um efeito sonoro sintetizado na engine (jump, coin, hit, explosion, win).',
        inputSchema: {
            type: 'object',
            properties: { type: { type: 'string', description: 'Tipo: jump, coin, hit, explosion ou win' } }
        }
    },
    {
        name: 'spawn_particles',
        description: 'Dispara uma explosão de partículas em qualquer posição X/Y do viewport.',
        inputSchema: {
            type: 'object',
            properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                color: { type: 'string' },
                count: { type: 'number' }
            }
        }
    },
    {
        name: 'save_project',
        description: 'Salva o projeto atual no localStorage e sincroniza backup com o servidor.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'get_snapshots',
        description: 'Lista todos os snapshots salvos na engine.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'restore_snapshot',
        description: 'Restaura um snapshot pelo ID.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'ID do snapshot' } },
            required: ['id']
        }
    },
    {
        name: 'log_message',
        description: 'Escreve uma mensagem no console Output da engine.',
        inputSchema: {
            type: 'object',
            properties: {
                message: { type: 'string' },
                type: { type: 'string', description: 'info, success, warn ou error' }
            },
            required: ['message']
        }
    },
    {
        name: 'send_chat_message',
        description: 'Envia uma mensagem visível no chat / console da engine.',
        inputSchema: {
            type: 'object',
            properties: {
                sender: { type: 'string', description: 'Nome da IA (padrão: Claude MCP)' },
                message: { type: 'string', description: 'Texto da mensagem' }
            },
            required: ['message']
        }
    },
    {
        name: 'get_chat_messages',
        description: 'Lê as mensagens enviadas no chat da aba Collab da engine.',
        inputSchema: {
            type: 'object',
            properties: { limit: { type: 'number', description: 'Quantidade máxima de mensagens' } }
        }
    },
    {
        name: 'ping_server',
        description: 'Mantém o servidor MCP ativo e retorna o status da engine e do backup em disco.',
        inputSchema: { type: 'object', properties: {} }
    }
];

function callEngineTool(tool, params, actor = 'Claude MCP') {
    return new Promise((resolve) => {
        if (!activeEngineSocket || activeEngineSocket.readyState !== 1) {
            return resolve({
                ok: false,
                error: 'Engine não conectada ao WebSocket. Abra godot_engine.html > aba Collab e clique em Conectar.'
            });
        }
        const id = `req_${++requestCounter}_${Date.now()}`;
        const timer = setTimeout(() => {
            pendingRequests.delete(id);
            resolve({ ok: false, error: `Timeout aguardando resposta da engine para "${tool}"` });
        }, 12000);

        pendingRequests.set(id, { resolve, timer });
        try {
            activeEngineSocket.send(JSON.stringify({ id, tool, params, actor }));
        } catch (err) {
            clearTimeout(timer);
            pendingRequests.delete(id);
            resolve({ ok: false, error: err.message });
        }
    });
}

async function handleMcpRequest(req) {
    const { id, method, params } = req || {};

    if (method === 'initialize') {
        return {
            jsonrpc: '2.0',
            id,
            result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'nexus-studio-mcp', version: '2.0.0' }
            }
        };
    }

    if (method === 'notifications/initialized') {
        return null;
    }

    if (method === 'tools/list') {
        return {
            jsonrpc: '2.0',
            id,
            result: { tools: MCP_TOOLS }
        };
    }

    if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments || {};

        if (toolName === 'ping_server') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            ok: true,
                            server: 'online',
                            engineConnected: Boolean(activeEngineSocket && activeEngineSocket.readyState === 1),
                            hasDiskBackup: Boolean(lastSyncedState),
                            toolsCount: MCP_TOOLS.length
                        }, null, 2)
                    }]
                }
            };
        }

        const idOnlyTools = ['delete_node', 'get_node', 'duplicate_node', 'restore_snapshot'];
        const engineParams = idOnlyTools.includes(toolName)
            ? args.id
            : (toolName === 'write_script' ? args.content : args);

        const result = await callEngineTool(toolName, engineParams, 'Claude MCP');

        // Screenshot retorna como bloco de imagem real (MCP image content) para a IA enxergar
        if (toolName === 'screenshot' && result && result.ok && typeof result.dataUrl === 'string') {
            const base64 = result.dataUrl.replace(/^data:image\/png;base64,/, '');
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    content: [
                        { type: 'image', data: base64, mimeType: 'image/png' },
                        { type: 'text', text: JSON.stringify({ ok: true, width: result.width, height: result.height }) }
                    ]
                }
            };
        }

        // Salva mensagens de chat no backup em disco também
        if (toolName === 'send_chat_message' && result && result.ok) {
            const list = Array.isArray(lastSyncedState.chatMessages) ? lastSyncedState.chatMessages : [];
            list.push({ sender: result.sender || 'Claude MCP', message: result.message || args.message, time: new Date().toLocaleTimeString('pt-BR'), ts: Date.now() });
            saveStateToDisk({ chatMessages: list.slice(-100) });
        }

        return {
            jsonrpc: '2.0',
            id,
            result: {
                content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
            }
        };
    }

    return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Método não suportado: ${method}` }
    };
}

function sendJsonRpc(obj) {
    process.stdout.write(JSON.stringify(obj) + '\n');
}

const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            status: 'online',
            server: 'nexus-studio-mcp',
            version: '2.0.0',
            engineConnected: Boolean(activeEngineSocket && activeEngineSocket.readyState === 1),
            hasDiskBackup: Boolean(lastSyncedState),
            mcpEndpoint: '/mcp',
            toolsCount: MCP_TOOLS.length,
            tools: MCP_TOOLS.map(t => t.name)
        }));
    }

    if (req.method === 'POST' && urlPath === '/mcp') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const payload = JSON.parse(body || '{}');
                const response = await handleMcpRequest(payload);
                if (!response) {
                    res.writeHead(204);
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(response));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: null,
                    error: { code: -32700, message: err.message }
                }));
            }
        });
        return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Rota não encontrada' }));
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
    // Fecha conexão antiga com segurança para evitar loop de duas conexões simultâneas
    if (activeEngineSocket && activeEngineSocket !== ws) {
        try { activeEngineSocket.terminate(); } catch {}
    }
    activeEngineSocket = ws;
    ws.isAlive = true;
    console.error('[Nexus MCP] Engine conectada via WebSocket');

    // Envia backup de chat/estado ao conectar
    if (lastSyncedState) {
        try {
            ws.send(JSON.stringify({ type: 'restore_state', state: lastSyncedState }));
        } catch {}
    }

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('message', (data) => {
        try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'ping') {
                      if (msg.type === 'ping') {
                ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
                return;
            }
            if (msg.type === 'chat_message') {
                const list = Array.isArray(lastSyncedState.chatMessages) ? lastSyncedState.chatMessages : [];
                list.push({ sender: msg.sender || 'Você', message: msg.message || '', time: msg.time || new Date().toLocaleTimeString('pt-BR'), ts: Date.now() });
                saveStateToDisk({ chatMessages: list.slice(-100) });
                return;
            }
            if (msg.type === 'sync_state' && msg.state) {
                saveStateToDisk(msg.state);
                return;
            }
            if (msg.id && pendingRequests.has(msg.id)) {
                const { resolve, timer } = pendingRequests.get(msg.id);
                clearTimeout(timer);
                pendingRequests.delete(msg.id);
                resolve(msg.result !== undefined ? msg.result : msg);
            }
        } catch (err) {
            console.error('[Nexus MCP] Erro ao processar mensagem WS:', err.message);
        }
    });

    ws.on('close', () => {
        if (activeEngineSocket === ws) activeEngineSocket = null;
        console.error('[Nexus MCP] Engine desconectada');
    });
});

setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
}, 25000);

const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_KEEPALIVE_URL;
if (SELF_URL) {
    setInterval(() => {
        try {
            const lib = SELF_URL.startsWith('https') ? require('https') : require('http');
            lib.get(SELF_URL, (res) => res.resume()).on('error', () => {});
        } catch {}
    }, 10 * 60 * 1000);
}

server.listen(PORT, () => {
    console.error(`[Nexus MCP] Servidor HTTP + WebSocket online na porta ${PORT} (${MCP_TOOLS.length} ferramentas)`);
});

if (!process.env.RENDER && process.stdin && process.stdin.isTTY === false) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const req = JSON.parse(trimmed);
            const res = await handleMcpRequest(req);
            if (res) sendJsonRpc(res);
        } catch {}
    });
}
