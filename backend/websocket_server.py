from geventwebsocket import WebSocketServer, WebSocketApplication, Resource
import threading
import time
import queue

import security

connected_clients = []
message_queue = queue.Queue() 

class WebSocketApp(WebSocketApplication):
    def on_open(self):
        # A web page can open ws://localhost:5002 too, and every client gets
        # the live voice transcription - dictated text included.
        if not security.is_trusted_origin(self.ws.environ.get("HTTP_ORIGIN")):
            print("INFO: Rejected WebSocket connection from an untrusted origin")
            self.ws.close()
            return
        connected_clients.append(self.ws)
        print("INFO: New WebSocket connection established")
    
    def on_message(self, message):
        if message:
            self.ws.send(f"Echo: {message}")

    def on_close(self, reason):
        print("INFO: WebSocket connection closed")
        if self.ws in connected_clients:
            connected_clients.remove(self.ws)

    def keep_alive(self):
        while not self.ws.closed:
            try:
                self.ws.send('ping')
                time.sleep(30)  
            except Exception as e:
                print(f"INFO: Error sending ping to WebSocket: {e}")
                break


def websocket_server():
    port = 5002
    resource = Resource([('/', WebSocketApp)])
    ws_server = WebSocketServer(('127.0.0.1', port), resource)
    print(f"INFO: Starting WebSocket server on ws:// on port {port}")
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
            print(f"INFO: Error sending message to WebSocket: {e}")


def start_websocket_server():
    # Daemon threads: both run for as long as the backend does, and must not
    # keep it running once Ctrl+C has stopped the Flask server.
    websocket_thread = threading.Thread(target=websocket_server, daemon=True)
    websocket_thread.start()

    message_sending_thread = threading.Thread(target=send_message_from_queue, daemon=True)
    message_sending_thread.start()
