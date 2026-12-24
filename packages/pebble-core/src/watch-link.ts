/**
 * Runs pebble-tool's `install` and `logs` with its own Python so that a lost connection ends them. By itself
 * (5.3.0 to 5.4.0) the thread that reads from the phone just stops then, and nothing tells the waiting main
 * thread: `install` waits out its 300 s, and nothing at all notices a network that is gone. pebble-tool is not
 * changed; a name that a later version no longer has leaves that part as pebble-tool does it.
 *
 * argv: seconds without a sign of life from the network (`silent`), and from the phone behind CloudPebble while
 * it installs (`quiet`), then the pebble command. Prints LOST_RE's line and exits with 1 when the connection is lost:
 *  - closed: closed or reset by the other side; left: the CloudPebble proxy says that the phone has gone.
 *  - silent: the kernel received nothing for so long, not even the acknowledgement of a TCP keepalive probe
 *    (every 5 s). These come from the other side's kernel, so a phone that is busy with a large app still answers.
 *    While a peer accepts no data (zero window) the probes get rarer, so the limit is twice as long then.
 *  - quiet: behind the proxy the network says nothing about the phone. Then what counts is any message of the
 *    phone, which includes what the watch sends; without one it gets `quiet` plus the time for the app at 2 KB/s.
 * `sent` tells whether the whole app was handed to the network. The script has no double quotes, which wsl.ts refuses.
 */
export const WATCH_LINK = `
import os, sys, threading, time

silent, quiet, pebble = float(sys.argv[1]), float(sys.argv[2]), sys.argv[3]
sys.argv = sys.argv[3:]
lock = threading.Lock()
sent = answered = heard = None
size = 0

def lost(kind, why=''):
    with lock:
        if answered is not None:
            # The phone has answered: pebble-tool gets the time to say so, and only a log stream has something to lose.
            time.sleep(max(0, answered + 1 - time.monotonic()))
            if '--logs' not in sys.argv:
                return
        print('Connection lost (%s, %s): %s' % (kind, 'sent' if sent else 'not sent', ' '.join(str(why).split())), flush=True)
        os._exit(1)

def network_silence(sock):
    # struct tcp_info: tcpi_backoff, tcpi_unacked, tcpi_last_data_recv and tcpi_last_ack_recv (ms).
    info = sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 60)
    words = struct.unpack_from('=13I', info, 8)
    return min(words[11:13]) / 1000, silent * 2 if info[4] and not words[4] else silent

def watch(ws):
    while True:
        time.sleep(1)
        try:
            silence, limit = network_silence(ws.sock)
        except Exception:
            return
        if silence > limit:
            lost('silent', 'nothing received for %d s' % silence)
        if sent and answered is None and '--cloudpebble' in sys.argv:
            silence = time.monotonic() - max(sent, heard or 0)
            if silence > quiet + size / 2000:
                lost('quiet', 'no message from the phone for %d s' % silence)

try:
    import socket, struct
    import pebble_tool
except Exception:
    os.execv(pebble, sys.argv)

try:
    import websocket
    from libpebble2.communication import PebbleConnection
    from libpebble2.communication.transports.websocket import WebsocketTransport
    from libpebble2.exceptions import ConnectionError as Closed

    GONE = (Closed, websocket.WebSocketException, OSError)
    create, read, send = websocket.create_connection, WebsocketTransport.read_packet, WebsocketTransport.send_packet
    run_sync, run_async = PebbleConnection.run_sync, PebbleConnection.run_async

    def create_connection(*args, **kwargs):
        ws = create(*args, **kwargs)
        try:
            ws.sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            ws.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, 5)
            ws.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 5)
            # websocket-client sets 3, which would end it before the limit here.
            ws.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 12)
            network_silence(ws.sock)
            threading.Thread(target=watch, args=(ws,), daemon=True).start()
        except Exception:
            pass
        return ws

    def read_packet(self):
        global answered, heard
        try:
            target, packet = read(self)
        except GONE as e:
            lost('closed', e)
            raise
        heard = time.monotonic()
        name = type(packet).__name__
        if name == 'WebSocketInstallStatus':
            answered = heard
        elif name == 'WebSocketProxyConnectionStatusUpdate' and packet.status == 0 and threading.current_thread() is not threading.main_thread():
            # Before that, in the main thread, pebble-tool itself says that no phone is there.
            lost('left')
        return target, packet

    def send_packet(self, message, *args, **kwargs):
        global sent, size
        try:
            result = send(self, message, *args, **kwargs)
        except GONE as e:
            lost('closed', e)
            raise
        if type(message).__name__ == 'WebSocketInstallBundle':
            size, sent = len(message.pbw), time.monotonic()
        return result

    def reader(self):
        why = ''
        try:
            run_sync(self)
        except Exception as e:
            why = '%s: %s' % (type(e).__name__, e)
        lost('closed', why)

    def connected(self):
        print('Waiting for the watch to answer...', flush=True)
        return run_async(self)

    websocket.create_connection = create_connection
    WebsocketTransport.read_packet, WebsocketTransport.send_packet = read_packet, send_packet
    PebbleConnection.run_sync, PebbleConnection.run_async = reader, connected
except (ImportError, AttributeError):
    pass

sys.exit(pebble_tool.run_tool())
`.trim();

/** The line above: the kind, whether the app was sent, and the detail. */
export const LOST_RE = /^Connection lost \((closed|left|silent|quiet), (not sent|sent)\): ?(.*)$/m;
