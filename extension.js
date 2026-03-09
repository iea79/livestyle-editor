const vscode = require('vscode');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');

let sass = null;
let less = null;
let postcss = null;
try {
    sass = require('sass');
} catch (_) {}
try {
    less = require('less');
} catch (_) {}
try {
    postcss = require('postcss');
} catch (_) {}

const DEFAULT_PORT = 8765;
const DEBOUNCE_MS = 200;
const CSS_LIKE = /\.(css|scss|sass|less)$/i;
const SCSS_LIKE = /\.(scss|sass)$/i;
const LESS_LIKE = /\.less$/i;

let wsServer = null;
let clients = new Set();
let statusBarItem = null;
let outputChannel = null;
let debounceTimer = null;
let compiledCssWatchers = [];
let compiledCssDebounce = null;
let lastSentUri = null;
let serverRunning = false;

function isDebug() {
    return vscode.workspace.getConfiguration('livestyleSync').get('debug') === true;
}

function log(msg, isError) {
    if (!outputChannel) return;
    if (!isError && !isDebug()) return;
    const ts = new Date().toLocaleTimeString('ru-RU', { hour12: false });
    outputChannel.appendLine(`[${ts}] ${msg}`);
}

function logAlways(msg) {
    if (!outputChannel) return;
    const ts = new Date().toLocaleTimeString('ru-RU', { hour12: false });
    outputChannel.appendLine(`[${ts}] ${msg}`);
}

function normSelector(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
}

function getCompiledCssPaths() {
    const raw = vscode.workspace.getConfiguration('livestyleSync').get('compiledCssPath');
    const root = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
    if (!root) return [];
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'string' && raw.trim() ? [raw.trim()] : []);
    return list
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean)
        .map((p) => (path.isAbsolute(p) ? p : path.join(root, p)));
}

function compileScssToCss(text, filePath) {
    if (!sass) {
        logAlways('SCSS: модуль sass не загружен. В папке расширения выполните: yarn install');
        return null;
    }
    try {
        const options = { style: 'expanded' };
        const loadPaths = [];
        const root = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
        if (root) {
            loadPaths.push(root);
            loadPaths.push(path.join(root, 'scss'));
            const cfg = vscode.workspace.getConfiguration('livestyleSync');
            const extra = cfg.get('scssIncludePaths');
            if (Array.isArray(extra)) {
                extra.forEach((p) => {
                    if (typeof p !== 'string') return;
                    const trimmed = p.trim();
                    if (!trimmed) return;
                    const abs = path.isAbsolute(trimmed) ? trimmed : path.join(root, trimmed);
                    loadPaths.push(abs);
                });
            }
        }
        if (filePath) loadPaths.push(path.dirname(filePath));
        if (loadPaths.length) options.loadPaths = loadPaths;
        const result = sass.compileString(text, options);
        return result.css;
    } catch (err) {
        logAlways(`SCSS: ошибка компиляции — ${err.message}`);
        return null;
    }
}

function compileLessToCss(text, filePath, cb) {
    if (!less) {
        cb(null);
        return;
    }
    const options = { filename: filePath || 'input.less' };
    less.render(text, options).then(
        (output) => cb(output.css),
        (err) => {
            log(`Less compile error: ${err.message}`, true);
            cb(null);
        }
    );
}

function getRulesMapFromCss(css) {
    if (!postcss) return new Map();
    const root = postcss.parse(css);
    const map = new Map();
    root.walkRules((rule) => {
        const sel = normSelector(rule.selector);
        if (sel) map.set(sel, rule.clone());
    });
    return map;
}

function patchCssWithRules(css, rulesMap) {
    if (!postcss || rulesMap.size === 0) return css;
    const root = postcss.parse(css);
    const replaced = new Set();
    root.walkRules((rule) => {
        const sel = normSelector(rule.selector);
        if (rulesMap.has(sel)) {
            rule.replaceWith(rulesMap.get(sel).clone());
            replaced.add(sel);
        }
    });
    rulesMap.forEach((rule, sel) => {
        if (!replaced.has(sel)) root.append(rule.clone());
    });
    return root.toString();
}

function sendCssToClients(css, filename) {
    if (!serverRunning) return;
    if (clients.size === 0) {
        logAlways(`не отправлено (нет подключённых клиентов): ${filename || 'css'}`);
        return;
    }
    const payload = JSON.stringify({ css, filename: filename || '' });
    let n = 0;
    clients.forEach((ws) => {
        if (ws.readyState === 1) {
            ws.send(payload);
            n++;
        }
    });
    if (n === 0) {
        logAlways(`клиенты есть (${clients.size}), но ни один не в состоянии OPEN — соединение могло закрыться`);
    } else {
        logAlways(`отправлено "${filename || 'css'}" → ${n} клиент(ов), ${css.length} байт`);
    }
}

function readAndSendAllCompiledCss() {
    const paths = getCompiledCssPaths();
    if (!paths.length || !serverRunning || clients.size === 0) return;
    paths.forEach((filePath) => {
        try {
            const css = fs.readFileSync(filePath, 'utf8');
            sendCssToClients(css, path.basename(filePath));
        } catch (err) {
            log(`read compiled CSS failed: ${filePath} — ${err.message}`, true);
        }
    });
}

function onScssChangePatchAndSend(scssText, scssFilePath) {
    const compiledCss = compileScssToCss(scssText, scssFilePath);
    if (!compiledCss) {
        logAlways(`SCSS: не удалось скомпилировать "${path.basename(scssFilePath)}", отправка отменена`);
        return;
    }
    const paths = getCompiledCssPaths();
    if (!paths.length) {
        sendCssToClients(compiledCss, path.basename(scssFilePath));
        return;
    }
    const rulesMap = getRulesMapFromCss(compiledCss);
    if (rulesMap.size === 0) {
        paths.forEach((filePath) => {
            sendCssToClients(compiledCss, path.basename(filePath));
        });
        return;
    }
    paths.forEach((filePath) => {
        try {
            const currentCss = fs.readFileSync(filePath, 'utf8');
            const patched = patchCssWithRules(currentCss, rulesMap);
            sendCssToClients(patched, path.basename(filePath));
        } catch (err) {
            sendCssToClients(compiledCss, path.basename(filePath));
        }
    });
}

function startCompiledCssWatchers() {
    stopCompiledCssWatchers();
    const paths = getCompiledCssPaths();
    const root = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
    if (!root || !paths.length) return;
    compiledCssWatchers = paths.map((filePath) => {
        const rel = path.relative(root, filePath).replace(/\\/g, '/');
        const watcher = vscode.workspace.createFileSystemWatcher('**/' + rel);
        watcher.onDidChange(() => {
            clearTimeout(compiledCssDebounce);
            compiledCssDebounce = setTimeout(readAndSendAllCompiledCss, DEBOUNCE_MS);
        });
        watcher.onDidCreate(() => readAndSendAllCompiledCss());
        return watcher;
    });
    readAndSendAllCompiledCss();
}

function stopCompiledCssWatchers() {
    compiledCssWatchers.forEach((w) => w.dispose());
    compiledCssWatchers = [];
    clearTimeout(compiledCssDebounce);
    compiledCssDebounce = null;
}

function createServer(port) {
    if (wsServer) {
        wsServer.close();
        clients.clear();
    }
    wsServer = new WebSocket.Server({ port });
    logAlways(`сервер слушает порт ${port}`);
    wsServer.on('connection', (ws) => {
        clients.forEach((c) => {
            try { c.close(); } catch (_) {}
        });
        clients.clear();
        clients.add(ws);
        logAlways(`клиент подключён (один активный)`);
        if (getCompiledCssPaths().length) {
            log('sending compiled CSS from paths (on connect)');
            setTimeout(readAndSendAllCompiledCss, 50);
        } else {
            const doc = vscode.window.activeTextEditor?.document;
            if (doc && CSS_LIKE.test(doc.uri.fsPath)) {
                const text = doc.getText();
                const fn = path.basename(doc.uri.fsPath);
                const send = (css) => {
                    if (css && ws.readyState === 1) ws.send(JSON.stringify({ css, filename: fn }));
                };
                if (SCSS_LIKE.test(fn)) {
                    const css = compileScssToCss(text, doc.uri.fsPath);
                    if (css) {
                        log(`on connect: sent compiled SCSS "${fn}"`);
                        send(css);
                    }
                } else if (LESS_LIKE.test(fn)) {
                    compileLessToCss(text, doc.uri.fsPath, (css) => {
                        if (css) log(`on connect: sent compiled Less "${fn}"`);
                        send(css);
                    });
                } else {
                    log(`on connect: sent CSS "${fn}"`);
                    send(text);
                }
            }
        }
        updateStatus();
        ws.on('message', (data) => {
            try {
                const msg = JSON.parse(data.toString());
                if (msg && msg.type === 'ping' && ws.readyState === 1) {
                    ws.send(JSON.stringify({ type: 'pong' }));
                }
            } catch (_) {}
        });
        ws.on('close', () => {
            clients.delete(ws);
            logAlways(`клиент отключён, всего: ${clients.size}`);
            updateStatus();
        });
        ws.on('error', () => {
            clients.delete(ws);
            logAlways('ошибка клиента, удалён');
            updateStatus();
        });
    });
    wsServer.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            logAlways(`порт ${port} занят`);
            vscode.window.showErrorMessage(`LiveStyle Sync: порт ${port} занят. Выберите другой в настройках.`);
        }
    });
    return wsServer;
}

function updateStatus() {
    if (!statusBarItem) return;
    if (!serverRunning) {
        statusBarItem.text = '$(debug-start) LiveStyle (выкл)';
        statusBarItem.tooltip = 'Нажмите для запуска сервера или выполните команду: LiveStyle Sync: запустить сервер';
    } else {
        const count = clients.size;
        statusBarItem.text = count > 0 ? '$(broadcast) LiveStyle ' + count + ' ✓' : '$(broadcast) LiveStyle';
        statusBarItem.tooltip = count ? 'Браузер подключён. Редактируйте CSS/SCSS — изменения уйдут в вкладку. Нажмите для остановки.' : 'Подключите расширение в браузере к ws://localhost:' + getPort();
    }
    statusBarItem.show();
}

function getPort() {
    return vscode.workspace.getConfiguration('livestyleSync').get('port') || DEFAULT_PORT;
}

function onDocumentChange(e) {
    const doc = e.document;
    if (!CSS_LIKE.test(doc.uri.fsPath)) return;
    if (doc.uri.toString() !== lastSentUri) lastSentUri = doc.uri.toString();
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        const text = doc.getText();
        const fsPath = doc.uri.fsPath;
        const filename = path.basename(fsPath);
        const paths = getCompiledCssPaths();
        const isDirty = doc.isDirty;
        logAlways(`изменён файл: ${filename}${isDirty ? ' (не сохранён)' : ''}`);
        if (SCSS_LIKE.test(filename)) {
            onScssChangePatchAndSend(text, fsPath);
        } else if (LESS_LIKE.test(filename)) {
            compileLessToCss(text, fsPath, (css) => {
                if (css) sendCssToClients(css, filename);
            });
        } else {
            sendCssToClients(text, filename);
        }
    }, DEBOUNCE_MS);
}

function startServer() {
    if (serverRunning) {
        log('start: already running');
        vscode.window.showInformationMessage('LiveStyle Sync: сервер уже запущен.');
        return;
    }
    const port = getPort();
    try {
        createServer(port);
        serverRunning = true;
        startCompiledCssWatchers();
        logAlways(`сервер запущен ws://localhost:${port}`);
        vscode.window.showInformationMessage(`LiveStyle Sync: сервер запущен ws://localhost:${port}. Подключите расширение в браузере.`);
        updateStatus();
    } catch (err) {
        logAlways(`ошибка запуска: ${err.message}`);
        vscode.window.showErrorMessage('LiveStyle Sync: не удалось запустить сервер. ' + err.message);
    }
}

function stopServer() {
    if (!serverRunning) {
        log('stop: not running');
        vscode.window.showInformationMessage('LiveStyle Sync: сервер не запущен.');
        return;
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    stopCompiledCssWatchers();
    if (wsServer) wsServer.close();
    wsServer = null;
    clients.clear();
    serverRunning = false;
    logAlways('сервер остановлен');
    updateStatus();
    vscode.window.showInformationMessage('LiveStyle Sync: сервер остановлен.');
}

function activate(context) {
    outputChannel = vscode.window.createOutputChannel('LiveStyle Sync');
    context.subscriptions.push({ dispose: () => { outputChannel = null; } });
    logAlways('LiveStyle Sync активирован. Включите сервер (клик по статус-бару). В настройках включите Debug для подробного лога.');
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    context.subscriptions.push(statusBarItem);
    statusBarItem.command = 'livestyleSync.toggle';
    try {
        updateStatus();
    } catch (e) {
        statusBarItem.text = 'LiveStyle';
        statusBarItem.show();
    }

    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(onDocumentChange));

    context.subscriptions.push(
        vscode.commands.registerCommand('livestyleSync.start', () => {
            startServer();
        }),
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('livestyleSync.stop', () => {
            stopServer();
        }),
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('livestyleSync.toggle', () => {
            if (serverRunning) stopServer();
            else startServer();
        }),
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('livestyleSync.restart', () => {
            stopServer();
            startServer();
        }),
    );
}

function deactivate() {
    if (debounceTimer) clearTimeout(debounceTimer);
    stopCompiledCssWatchers();
    if (wsServer) wsServer.close();
    clients.clear();
    serverRunning = false;
    if (statusBarItem) statusBarItem.dispose();
    if (outputChannel) outputChannel.dispose();
    outputChannel = null;
}

module.exports = { activate, deactivate };
