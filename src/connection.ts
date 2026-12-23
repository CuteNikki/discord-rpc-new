// Libraries
import { existsSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
// Types
import type { OpCode, PathData } from './types';

const IPC_SOCKET_NAME = 'discord-ipc';
const WINDOWS_IPC_PIPE_PATH = `\\\\?\\pipe\\${IPC_SOCKET_NAME}`;

const { XDG_RUNTIME_DIR, TMPDIR, TMP, TEMP } = process.env;
const UNIX_TEMP_DIR_FALLBACK = '/tmp';

// Helper to safely get the base prefix without realpathSync throwing ENOENT
const getPrefix = () => XDG_RUNTIME_DIR ?? TMPDIR ?? TMP ?? TEMP ?? UNIX_TEMP_DIR_FALLBACK;

const defaultPathList: PathData[] = [
  {
    platform: ['win32'],
    format: (id) => `${WINDOWS_IPC_PIPE_PATH}-${id}`,
  },
  // MacOS and Linux (Standard)
  {
    platform: ['darwin', 'linux'],
    format: (id) => join(getPrefix(), `${IPC_SOCKET_NAME}-${id}`),
  },
  // Linux (Snap)
  {
    platform: ['linux'],
    format: (id) => join(getPrefix(), 'snap.discord', `${IPC_SOCKET_NAME}-${id}`),
  },
];

// Linux (Flatpak) - Covers Stable, Canary, PTB, and Vesktop
const flatpakApps = ['com.discordapp.Discord', 'com.discordapp.DiscordCanary', 'com.discordapp.DiscordPTB', 'dev.vencord.Vesktop'];

for (const app of flatpakApps) {
  defaultPathList.push({
    platform: ['linux'],
    format: (id) => join(getPrefix(), 'app', app, `${IPC_SOCKET_NAME}-${id}`),
  });
}

export class SocketConnection {
  /**
   * Socket connection to Discord IPC
   */
  private socket?: Socket;
  /**
   * Buffer for incoming data
   */
  private buffer = Buffer.alloc(0);

  /**
   * Callback for incoming data
   */
  private dataCallback?: (op: OpCode, data: any) => void;

  /**
   * Callback for socket close event
   */
  private closeCallback?: () => void;

  /**
   * Connects to the Discord IPC socket.
   * @param index Pipe index (0-9)
   * @returns Promise that resolves when connected
   */
  async connect(index = 0): Promise<void> {
    if (index > 9) {
      throw new Error('Could not find a running Discord instance after searching 10 pipes.');
    }

    const useablePath: string[] = [];
    for (const path of defaultPathList) {
      if (!path.platform.includes(process.platform)) continue;
      const socketPath = path.format(index);

      // Skip if the socket path doesn't exist (only for non-Windows platforms)
      if (process.platform !== 'win32' && !existsSync(socketPath)) continue;
      useablePath.push(socketPath);
    }

    // The old connection is done, also when it hasn't noticed yet
    this.destroy();

    // One at a time, as several can exist: another Discord app's, or a dead one left behind by a crash
    for (const path of useablePath) {
      try {
        const socket = await this.tryConnect(path);
        this.socket = socket;
        this.setupBufferHandler(socket);
        return;
      } catch (err: any) {
        // Nobody is listening there, so try the next one
        if (err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') throw err;
      }
    }

    return this.connect(index + 1);
  }

  /**
   * Opens a socket on a single path.
   * @param path Path of the socket or pipe
   * @returns Promise that resolves with the connected socket
   */
  private tryConnect(path: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(path);

      const onError = (err: Error) => {
        socket.destroy();
        reject(err);
      };

      socket.once('error', onError);
      socket.once('connect', () => {
        socket.off('error', onError);
        // A broken connection also closes, which is where it's handled
        socket.on('error', () => {});
        resolve(socket);
      });
    });
  }

  /**
   * Preserves your original buffering logic while linking it
   * to the Client's centralized handler.
   */
  private setupBufferHandler(socket: Socket) {
    // A previous connection may have broken off in the middle of a packet
    this.buffer = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return;
      // Your original logic: Append new data to our existing buffer
      this.buffer = Buffer.concat([this.buffer, chunk]);

      // Process all full packets in the buffer
      while (this.buffer.length >= 8) {
        const op = this.buffer.readUInt32LE(0);
        const len = this.buffer.readUInt32LE(4);

        if (this.buffer.length >= 8 + len) {
          const packetData = this.buffer.subarray(8, 8 + len);
          const payload = JSON.parse(packetData.toString());

          // Trigger the callback registered by the Client
          this.dataCallback?.(op, payload);

          this.buffer = this.buffer.subarray(8 + len);
        } else {
          break;
        }
      }
    });

    socket.on('close', () => {
      // Only the current connection counts, not one that was replaced or closed on purpose
      if (this.socket !== socket) return;
      this.closeCallback?.();
    });
  }

  /**
   * Closes the socket connection to Discord.
   */
  destroy() {
    const socket = this.socket;
    this.socket = undefined;
    socket?.destroy();
  }

  /**
   * Sends a payload to Discord over the socket connection.
   * @param op OpCode of the payload
   * @param payload Payload object to send
   */
  send(op: OpCode, payload: object) {
    const encoded = Buffer.from(JSON.stringify(payload));
    const header = Buffer.alloc(8);
    header.writeUInt32LE(op, 0);
    header.writeUInt32LE(encoded.length, 4);
    this.socket?.write(Buffer.concat([header, encoded]));
  }

  /**
   * This is now called exactly once by the Client constructor.
   */
  onData(callback: (op: OpCode, data: any) => void) {
    this.dataCallback = callback;
  }

  /**
   * Sets a custom path list for the socket connection.
   * @param pathList Array of PathData objects
   */
  setPathList(pathList: PathData[]) {
    for (const path of pathList) {
      // Add the path to the beginning of the list
      defaultPathList.unshift(path);
    }
  }

  /**
   * Registers a callback for when the socket connection is closed.
   * @param callback Function to call when the socket is closed
   */
  onClose(callback: () => void) {
    this.closeCallback = callback;
  }
}
