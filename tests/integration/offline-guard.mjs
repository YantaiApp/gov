// 离线集成测试断网守卫：阻断一切真实全局 fetch、HTTP/HTTPS 与 TCP 外联尝试。
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export class OfflineNetworkGuardError extends Error {
  constructor(target) {
    super(`离线集成测试禁止访问真实网络：${target}`);
    this.name = 'OfflineNetworkGuardError';
  }
}

let installed = false;

export function isOfflineGuardInstalled() {
  return installed;
}

export function installOfflineGuard() {
  if (installed) return;
  installed = true;

  globalThis.fetch = async (input) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url ?? 'unknown';
    throw new OfflineNetworkGuardError(`fetch ${target}`);
  };

  const blockHttp = (proto) => () => {
    throw new OfflineNetworkGuardError(`${proto}.request`);
  };
  http.request = blockHttp('http');
  http.get = blockHttp('http');
  https.request = blockHttp('https');
  https.get = blockHttp('https');

  const origConnect = net.connect;
  net.connect = function blockedConnect(...args) {
    const first = args[0];
    // 放行本地 IPC 命名管道/Unix 套接字（若有），其余 TCP 全部阻断。
    if (typeof first === 'string' || (first && typeof first === 'object' && 'path' in first && !('host' in first) && !('port' in first))) {
      return origConnect.apply(this, args);
    }
    throw new OfflineNetworkGuardError(`net.connect ${JSON.stringify(first)}`);
  };
  net.createConnection = net.connect;
}
