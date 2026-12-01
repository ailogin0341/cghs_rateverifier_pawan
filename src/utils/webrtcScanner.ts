import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type { MobileConnectionStatus } from '../types/cghs';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface ReceivedBinaryImage {
  transferId: string;
  name: string;
  mimeType: string;
  size: number;
  blob: Blob;
  objectUrl: string;
  pageOrder: number;
}

type SignallingPayload =
  | { kind: 'ready'; deviceLabel?: string }
  | { kind: 'offer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; candidate: RTCIceCandidateInit }
  | { kind: 'status'; status: MobileConnectionStatus; deviceLabel?: string }
  | { kind: 'capture-request' }
  | { kind: 'terminate'; reason?: string };

const MAX_INCOMING_IMAGE_BYTES = 15 * 1024 * 1024;
const DATA_CHANNEL_CHUNK_BYTES = 24 * 1024;
const DATA_CHANNEL_HIGH_WATERMARK = 512 * 1024;

export function createRealtimeSignallingChannel(
  supabase: SupabaseClient,
  topic: string,
  onSignal: (payload: SignallingPayload) => void,
  onSubscribed?: (ok: boolean) => void
): RealtimeChannel {
  const channel = supabase.channel(topic, {
    config: {
      private: true,
      broadcast: { self: false, ack: false },
    },
  });

  channel.on('broadcast', { event: 'rtc-signal' }, (msg) => {
    const payload = (msg?.payload || {}) as SignallingPayload;
    if (payload && typeof payload.kind === 'string') {
      onSignal(payload);
    }
  });

  channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') {
      onSubscribed?.(true);
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      onSubscribed?.(false);
    }
  });

  return channel;
}

export async function sendRealtimeSignal(
  channel: RealtimeChannel | null,
  payload: SignallingPayload
): Promise<void> {
  if (!channel) return;
  try {
    await channel.send({
      type: 'broadcast',
      event: 'rtc-signal',
      payload,
    });
  } catch {
    // non-fatal signalling send failure
  }
}

export async function sendBlobOverDataChannel(
  dc: RTCDataChannel,
  blob: Blob,
  meta: { name: string; mimeType: string; pageOrder: number },
  onProgress?: (percent: number) => void
): Promise<void> {
  if (dc.readyState !== 'open') {
    throw new Error('Peer-to-peer WebRTC channel is not open yet.');
  }
  if (blob.size <= 0 || blob.size > MAX_INCOMING_IMAGE_BYTES) {
    throw new Error('Captured image exceeds 15 MB transfer limit.');
  }

  const transferId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const totalChunks = Math.max(1, Math.ceil(blob.size / DATA_CHANNEL_CHUNK_BYTES));

  dc.bufferedAmountLowThreshold = 128 * 1024;

  dc.send(
    JSON.stringify({
      kind: 'file-start',
      transferId,
      name: meta.name,
      mimeType: meta.mimeType || 'image/jpeg',
      size: blob.size,
      totalChunks,
      pageOrder: meta.pageOrder,
    })
  );

  const buffer = await blob.arrayBuffer();
  let offset = 0;
  let sentChunks = 0;

  while (offset < buffer.byteLength) {
    if (dc.readyState !== 'open') {
      throw new Error('WebRTC data channel disconnected during transfer.');
    }
    if (dc.bufferedAmount > DATA_CHANNEL_HIGH_WATERMARK) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          dc.removeEventListener('bufferedamountlow', handler);
          resolve();
        }, 1500);
        const handler = () => {
          clearTimeout(timer);
          dc.removeEventListener('bufferedamountlow', handler);
          resolve();
        };
        dc.addEventListener('bufferedamountlow', handler);
      });
    }

    const end = Math.min(offset + DATA_CHANNEL_CHUNK_BYTES, buffer.byteLength);
    dc.send(buffer.slice(offset, end));
    offset = end;
    sentChunks += 1;
    onProgress?.(Math.min(99, Math.round((sentChunks / totalChunks) * 100)));
  }

  dc.send(JSON.stringify({ kind: 'file-end', transferId }));
  onProgress?.(100);
}

export function attachDataChannelReceiver(
  dc: RTCDataChannel,
  handlers: {
    onProgress?: (percent: number, name: string) => void;
    onFileReceived: (file: ReceivedBinaryImage) => void;
    onControl?: (msg: { kind: string; [key: string]: unknown }) => void;
    onError?: (err: string) => void;
  }
) {
  dc.binaryType = 'arraybuffer';

  let current: {
    transferId: string;
    name: string;
    mimeType: string;
    size: number;
    totalChunks: number;
    pageOrder: number;
    chunks: ArrayBuffer[];
    receivedBytes: number;
  } | null = null;

  dc.onmessage = (evt) => {
    if (typeof evt.data === 'string') {
      try {
        const msg = JSON.parse(evt.data) as {
          kind?: string;
          transferId?: string;
          name?: string;
          mimeType?: string;
          size?: number;
          totalChunks?: number;
          pageOrder?: number;
        };
        if (msg.kind === 'file-start' && msg.transferId) {
          const declaredSize = Number(msg.size) || 0;
          if (declaredSize <= 0 || declaredSize > MAX_INCOMING_IMAGE_BYTES) {
            handlers.onError?.('Incoming page rejected: exceeds 15 MB size limit.');
            current = null;
            return;
          }
          current = {
            transferId: msg.transferId,
            name: String(msg.name || 'Scanned_Page.jpg'),
            mimeType: String(msg.mimeType || 'image/jpeg'),
            size: declaredSize,
            totalChunks: Number(msg.totalChunks) || 1,
            pageOrder: Number(msg.pageOrder) || 1,
            chunks: [],
            receivedBytes: 0,
          };
          handlers.onProgress?.(5, current.name);
        } else if (msg.kind === 'file-end' && current && msg.transferId === current.transferId) {
          const blob = new Blob(current.chunks, { type: current.mimeType });
          const objectUrl = URL.createObjectURL(blob);
          const done: ReceivedBinaryImage = {
            transferId: current.transferId,
            name: current.name,
            mimeType: current.mimeType,
            size: blob.size,
            blob,
            objectUrl,
            pageOrder: current.pageOrder,
          };
          current.chunks = [];
          current = null;
          handlers.onProgress?.(100, done.name);
          handlers.onFileReceived(done);
        } else if (msg.kind) {
          handlers.onControl?.(msg as { kind: string; [key: string]: unknown });
        }
      } catch {
        // ignore malformed JSON control message
      }
      return;
    }

    if (evt.data instanceof ArrayBuffer && current) {
      if (current.receivedBytes + evt.data.byteLength > MAX_INCOMING_IMAGE_BYTES) {
        current.chunks = [];
        current = null;
        handlers.onError?.('Incoming image exceeded 15 MB memory limit.');
        return;
      }
      current.chunks.push(evt.data);
      current.receivedBytes += evt.data.byteLength;
      const pct = Math.min(98, Math.round((current.receivedBytes / Math.max(1, current.size)) * 100));
      handlers.onProgress?.(pct, current.name);
    }
  };
}
