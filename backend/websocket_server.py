from geventwebsocket import WebSocketServer, WebSocketApplication, Resource
import logging
import threading
import queue

import security

logger = logging.getLogger(__name__)

connected_clients = []
message_queue = queue.Queue() 

class WebSocketApp(WebSocketApplication):
    def on_open(self):
        # A web page can open ws://localhost:5002 too, and every client gets
        # the live voice transcription - dictated text included.
        if not security.is_trusted_origin(self.ws.environ.get("HTTP_ORIGIN")):
            logger.warning("Rejected WebSocket connection from an untrusted origin")
            self.ws.close()
            return
        connected_clients.append(self.ws)
        logger.info("New WebSocket connection established")
    
    def on_message(self, message):
        # The panel only listens. Whatever a client sends is ignored, instead
        # of sent back, which WebSocketApplication does by default.
        pass

    def on_close(self, reason):
        logger.info("WebSocket connection closed")
        if self.ws in connected_clients:
            connected_clients.remove(self.ws)


def websocket_server():
    port = 5002
    resource = Resource([('/', WebSocketApp)])
    ws_server = WebSocketServer(('127.0.0.1', port), resource)
    logger.info("Starting WebSocket server on ws:// on port %s", port)
    ws_server.serve_forever()


def send_message_from_queue():
    # get() waits for the next command, so each one is sent as soon as it is heard.
    while True:
        try:
            command = message_queue.get()
            for ws in connected_clients:
                if not ws.closed:
                    ws.send(command)

        except Exception as e:
            logger.warning("Error sending message to WebSocket: %s", e)


def start_websocket_server():
    # Daemon threads: both run for as long as the backend does, and must not
    # keep it running once Ctrl+C has stopped the Flask server.
    websocket_thread = threading.Thread(target=websocket_server, daemon=True)
    websocket_thread.start()

    message_sending_thread = threading.Thread(target=send_message_from_queue, daemon=True)
    message_sending_thread.start()
