// utils/live-logs.js
import { EventEmitter } from 'node:events';

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

const history = [];
const MAX_HISTORY = 300;
let sequence = 0;

export function publishLog(level, message, meta = {}) {
    const entry = {
        id: `${Date.now()}-${++sequence}`,
        timestamp: new Date().toISOString(),
        level: ['info', 'warn', 'error', 'success'].includes(level)
            ? level
            : 'info',
        message: String(message ?? ''),
        meta
    };

    history.push(entry);
    if (history.length > MAX_HISTORY) history.shift();

    const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
    console[method](`[${entry.level.toUpperCase()}] ${entry.message}`);

    emitter.emit('log', entry);
    return entry;
}

export function subscribeLogs(listener) {
    emitter.on('log', listener);
    return () => emitter.off('log', listener);
}

export function getRecentLogs() {
    return [...history];
}