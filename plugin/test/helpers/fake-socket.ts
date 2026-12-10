// A hub WebSocket the test speaks for: open() accepts the connection, serverSends() delivers a frame,
// serverCloses() drops it; what the client sent is kept in `sent`.
import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf';
import type { WebSocketLike } from '../../src/api/hub';
import { ClientFrameSchema, ServerFrameSchema } from '../../src/gen/obsync/v1/obsync_pb';

export class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: Array<MessageInitShape<typeof ClientFrameSchema>['frame']> = [];
  closed = false;
  send(data: Uint8Array): void {
    this.sent.push(fromBinary(ClientFrameSchema, data).frame);
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  serverSends(frame: MessageInitShape<typeof ServerFrameSchema>['frame']): void {
    const b = toBinary(ServerFrameSchema, create(ServerFrameSchema, { frame }));
    this.onmessage?.({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  }
  serverCloses(): void {
    this.onclose?.({});
  }
}
