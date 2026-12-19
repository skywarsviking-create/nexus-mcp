
/**
 * Nexus Studio — Servidor MCP (Model Context Protocol) + Bridge WebSocket
 *
 * Rotas na nuvem (Render, Railway, etc.):
 * - GET  /      -> Status do servidor e da engine
 * - POST /call  -> Chamada HTTP simples (JSON)
 * - POST /mcp   -> Conector MCP remoto (Claude Web / Mobile / Desktop)
 * - WS   /      -> Conexão em tempo real com a engine (godot_engine.html)
 */

const { WebSocketServer } = require('ws');
const http = require('http');
const readline = require('readline');

// Na nuvem (Render, Railway, etc.) a porta vem de process.env.PORT
const PORT = Number(process.env.PORT || process.env.NEXUS_WS_PORT || 8765);
let activeEngineSocket = null;
let requestCounter = 0;
const pendingRequests = new Map();

// Definição das ferramentas MCP conectadas à window.NexusAPI da engine
const MCP_TOOLS = [
    {
        name: 'list_nodes',
        description: 'Lista todos os nodes da cena atual na Nexus Studio.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'create_node',
        description: 'Cria um novo node na cena atual.',
        inputSchema: {
            type: 'object',
            properties: {
                type: { type: 'string', description: 'Tipo do node (ex: Sprite2D, CharacterBody2D, StaticBody2D, Area2D, Label, Node2D)' },
                name: { type: 'string', description: 'Nome do node' },
                x: { type: 'number', description: 'Posição X' },
                y: { type: 'number', description: 'Posição Y' },
                width: { type: 'number', description: 'Largura' },
                height: { type: 'number', description: 'Altura' },
                color: { type: 'string', description: 'Cor em hexadecimal (ex: #ef4444)' },
                text: { type: 'string', description: 'Texto (para Label)' }
            },
            required: ['type']
        }
    },
    {
        name: 'update_node',
        description: 'Atualiza propriedades de um node existente na cena.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'ID do node' },
                props: { type: 'object', description: 'Propriedades para atualizar (x, y, width, height, color, text, name, visible)' }
            },
            required: ['id', 'props']
        }
    },
    {
        name: 'delete_node',
        description: 'Exclui um node da cena pelo ID.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'ID do node a ser excluído' }
            },
            required: ['id']
        }
    },
    {
        name: 'read_script',
        description: 'Lê o script GDScript atual (res://player.gd).',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'write_script',
        description: 'Atualiza o conteúdo do script GDScript atual (res://player.gd).',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: 'Novo código GDScript' }
            },
            required: ['content']
        }
    },
    {
        name: 'run_game',
        description: 'Inicia a execução do jogo no viewport.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'stop_game',
        description: 'Para a execução do jogo no viewport.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'save_project',
        description: 'Salva o projeto atual.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'get_node',
        description: 'Retorna os detalhes de um node específico pelo ID.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'ID do node' } },
            required: ['id']
        }
    },
    {
        name: 'duplicate_node',
        description: 'Duplica um node existente na cena.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'ID do node a duplicar' } },
            required: ['id']
        }
    },
    {
        name: 'clear_scene',
        description: 'Remove todos os nodes da cena (mantendo apenas o Main raiz).',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'set_project_settings',
        description: 'Altera configurações do projeto (bgColor, gridSize, playerSpeed, gravity).',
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
        name: 'get_snapshots',
        description: 'Lista os snapshots de histórico disponíveis para restauração.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'restore_snapshot',
        description: 'Restaura a cena e o script para um snapshot anterior.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string', description: 'ID do snapshot' } },
            required: ['id']
        }
    },
    {
        name: 'log_message',
        description: 'Envia uma mensagem para o console Output da engine.',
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
        name: 'batch_create_nodes',
        description: 'Cria vários nodes de uma vez para montar fases inteiras rapidamente.',
        inputSchema: {
            type: 'object',
            properties: {
                nodes: {
                    type: 'array',
                    description: 'Lista de objetos { type, name, x, y, width, height, color, text }'
                }
            },
            required: ['nodes']
        }
    },
    {
        name: 'draw_sprite_pixel',
        description: 'Desenha um sprite pixel art 16x16 diretamente em um node existente.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: { type: 'string', description: 'ID do node alvo' },
                pixels: {
                    type: 'array',
                    description: 'Lista de pixels { x, y, color }'
                }
            },
            required: ['nodeId', 'pixels']
        }
    },
    {
        name: 'play_sound',
        description: 'Toca um efeito sonoro sintetizado na engine (jump, coin, hit, explosion, win).',
        inputSchema: {
            type: 'object',
            properties: {
                type: { type: 'string', description: 'Tipo do som: jump, coin, hit, explosion ou win' }
            }
        }
    },
    {
        name: 'spawn_particles',
        description: 'Dispara uma explosão de partículas animadas na cena.',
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
        name: 'send_chat_message',
        description: 'Envia uma mensagem de chat para aparecer dentro da Nexus Studio para o usuário.',
        inputSchema: {
            type: 'object',
            properties: {
                message: { type: 'string', description: 'Mensagem de resposta para o usuário' },
                sender: { type: 'string', description: 'Nome de quem enviou (ex: Claude MCP)' }
            },
            required: ['message']
        }
    }
];

// Processador JSON-RPC compartilhado (funciona tanto no /mcp HTTP quanto no stdio local)
async function handleMcpRequest(req) {
    const { id, method, params } = req || {};

    if (method === 'initialize') {
        return {
            jsonrpc: '2.0',
            id,
            result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'nexus-studio-mcp', version: '1.0.0' }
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
        const idOnlyTools = ['delete_node', 'get_node', 'duplicate_node', 'restore_snapshot'];
        const engineParams = idOnlyTools.includes(toolName) ? args.id : (toolName === 'write_script' ? args.content : args);
        const result = await callEngineTool(toolName, engineParams, 'Claude MCP');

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
        error: { code: -32601, message: 'Método não suportado: ' + method }
    };
}

// Servidor HTTP + WebSocket na mesma porta (obrigatório para hospedagem na nuvem)
const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    // Health check / status
    if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            status: 'online',
            server: 'nexus-studio-mcp',
            engineConnected: Boolean(activeEngineSocket && activeEngineSocket.readyState === 1),
            mcpEndpoint: '/mcp',
            tools: MCP_TOOLS.map(t => t.name)
        }));
    }

    // Endpoint MCP Streamable HTTP para Claude Connectors
    if (req.method === 'POST' && req.url === '/mcp') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const payload = JSON.parse(body || '{}');
                const response = await handleMcpRequest(payload);
                if (response === null) {
                    res.writeHead(202);
                    return res.end();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(response));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: null,
                    error: { code: -32000, message: err.message }
                }));
            }
        });
        return;
    }

    // Endpoint HTTP direto para testes rápidos
    if (req.method === 'POST' && req.url === '/call') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const { tool, params, actor } = JSON.parse(body || '{}');
                const result = await callEngineTool(tool, params, actor || 'Remote HTTP');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, result }));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err.message }));
            }
        });
        return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Rota não encontrada' }));
});

const wss = new WebSocketServer({ server });

server.listen(PORT, '0.0.0.0', () => {
    process.stderr.write('[Nexus MCP] Servidor HTTP + WebSocket online na porta ' + PORT + '\n');
});

wss.on('connection', (ws) => {
    activeEngineSocket = ws;
    ws.isAlive = true;
    process.stderr.write('[Nexus MCP] Engine conectada via WebSocket!\n');

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('message', (raw) => {
        try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'ping') {
                ws.isAlive = true;
                ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
                return;
            }
            if (msg.id && pendingRequests.has(msg.id)) {
                const { resolve, timer } = pendingRequests.get(msg.id);
                clearTimeout(timer);
                pendingRequests.delete(msg.id);
                resolve(msg.result);
            }
        } catch (err) {
            process.stderr.write('[Nexus MCP] Erro ao ler resposta da engine: ' + err.message + '\n');
        }
    });

    ws.on('close', () => {
        if (activeEngineSocket === ws) activeEngineSocket = null;
        process.stderr.write('[Nexus MCP] Engine desconectada.\n');
    });
});

// Heartbeat para impedir que o Render/navegador derrube a conexão por inatividade
setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
}, 25000);

// Envia uma chamada de ferramenta para a engine conectada via WebSocket
function callEngineTool(tool, params = {}, actor = 'Claude MCP') {
    return new Promise((resolve, reject) => {
        if (!activeEngineSocket || activeEngineSocket.readyState !== 1) {
            return resolve({
                ok: false,
                error: 'Engine não conectada. Abra o godot_engine.html, vá na aba Collab e clique em Conectar.'
            });
        }

        const id = `req_${++requestCounter}_${Date.now()}`;
        const timer = setTimeout(() => {
            pendingRequests.delete(id);
            resolve({ ok: false, error: `Timeout ao executar "${tool}" na engine.` });
        }, 15000);

        pendingRequests.set(id, { resolve, reject, timer });

        activeEngineSocket.send(JSON.stringify({
            id,
            tool,
            params,
            actor
        }));
    });
}

// Helper para enviar resposta JSON-RPC no modo stdio
function sendJsonRpc(response) {
    process.stdout.write(JSON.stringify(response) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try {
        req = JSON.parse(line);
    } catch {
        return;
    }

    try {
        const response = await handleMcpRequest(req);
        if (response !== null) sendJsonRpc(response);
    } catch (err) {
        sendJsonRpc({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32000, message: err.message }
        });
    }
});
