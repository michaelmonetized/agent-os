declare module 'ws' {
  import type { IncomingMessage } from 'node:http';
  import type { EventEmitter } from 'node:events';

  export type RawData = Buffer | ArrayBuffer | Buffer[];

  export interface ClientOptions {
    headers?: Record<string, string>;
    handshakeTimeout?: number;
  }

  export interface ServerOptions {
    host?: string;
    port?: number;
    maxPayload?: number;
  }

  export class WebSocket extends EventEmitter {
    static readonly CONNECTING: 0;
    static readonly OPEN: 1;
    static readonly CLOSING: 2;
    static readonly CLOSED: 3;

    readonly readyState: number;

    constructor(address: string | URL, options?: ClientOptions);

    send(data: string | Buffer, cb?: (err?: Error) => void): void;
    ping(data?: string | Buffer): void;
    close(code?: number, data?: string): void;
    terminate(): void;

    on(event: 'open', listener: () => void): this;
    on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
  }

  export class WebSocketServer extends EventEmitter {
    constructor(options?: ServerOptions, callback?: () => void);

    address(): string | { address: string; family: string; port: number } | null;
    close(cb?: (err?: Error) => void): void;

    on(
      event: 'connection',
      listener: (ws: WebSocket, request: IncomingMessage) => void
    ): this;
    on(event: 'listening', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
  }
}
