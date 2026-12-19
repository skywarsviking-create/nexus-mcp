#!/usr/bin/env node
/**
 * Nexus Studio — Servidor MCP (Model Context Protocol) + Bridge WebSocket
 *
 * Como usar:
 * 1. Instale a dependência WebSocket:
 *    npm install ws
 * 2. Execute o servidor:
 *    node nexus_mcp_server.js
 * 3. Na sua engine (godot_engine.html), abra a aba "Collab" e clique em "Conectar"
 *    usando a URL: ws://localhost:8765
 * 4. Configure este arquivo no seu cliente MCP (ex: Claude Desktop, Cursor) via stdio.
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
// Servidor HTTP + WebSocket na mesma porta (obrigatório para hospedagem na nuvem)
const server = http.createServer(async (req, res) => {
    // Libera CORS para clientes web e IAs remotas
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    // Rota de status / Health Check
    if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            status: 'online',
            server: 'nexus-studio-mcp',
            engineConnected: Boolean(activeEngineSocket && activeEngineSocket.readyState === 1),
            tools: MCP_TOOLS.map(t => t.name)
        }));
    }

    // Rota HTTP para chamar ferramentas remotamente (ex: POST /call)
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
    process.stderr.write(`[Nexus MCP] Servidor HTTP + WebSocket online na porta ${PORT}\n`);
});

wss.on('connection', (ws) => {
    activeEngineSocket = ws;
    process.stderr.write('[Nexus MCP] Engine conectada via WebSocket!\n');

    ws.on('message', (raw) => {
        try {
            const msg = JSON.parse(raw.toString());
            if (msg.id && pendingRequests.has(msg.id)) {
                const { resolve, timer } = pendingRequests.get(msg.id);
                clearTimeout(timer);
                pendingRequests.delete(msg.id);
                resolve(msg.result);
            }
        } catch (err) {
            process.stderr.write(`[Nexus MCP] Erro ao ler resposta da engine: ${err.message}\n`);
        }
    });

    ws.on('close', () => {
        if (activeEngineSocket === ws) activeEngineSocket = null;
        process.stderr.write('[Nexus MCP] Engine desconectada.\n');
    });
});

// Envia uma chamada de ferramenta real para a engine via WebSocket
function callEngineTool(tool, params = {}, actor = 'MCP') {
    return new Promise((resolve, reject) => {
        if (!activeEngineSocket || activeEngineSocket.readyState !== 1) {
            return reject(new Error('Nenhuma instância da Nexus Studio conectada em ws://localhost:' + WS_PORT));
        }

        const id = `req_${++requestCounter}`;
        const timer = setTimeout(() => {
            pendingRequests.delete(id);
            reject(new Error(`Timeout ao executar ferramenta ${tool}`));
        }, 10000);

        pendingRequests.set(id, { resolve, timer });
        activeEngineSocket.send(JSON.stringify({ id, tool, params, actor }));
    });
}

// Resposta JSON-RPC 2.0 (protocolo MCP via stdio)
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

    const { id, method, params } = req;

    try {
        if (method === 'initialize') {
            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: '2024-11-05',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'nexus-studio-mcp', version: '1.0.0' }
                }
            });
        }

        if (method === 'notifications/initialized') {
            return;
        }

        if (method === 'tools/list') {
            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: { tools: MCP_TOOLS }
            });
        }

        if (method === 'tools/call') {
            const toolName = params?.name;
            const args = params?.arguments || {};
            const engineParams = toolName === 'update_node' ? args : (toolName === 'delete_node' ? args.id : (toolName === 'write_script' ? args.content : args));
            const result = await callEngineTool(toolName, engineParams, 'MCP Client');

            return sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: {
                    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
                }
            });
        }

        sendJsonRpc({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Método não suportado: ${method}` }
        });
    } catch (err) {
        sendJsonRpc({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: err.message }
        });
    }
});