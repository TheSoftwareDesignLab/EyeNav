import tobii_research as tr
import pyautogui
import time
import math
import logging
from collections import deque

logger = logging.getLogger(__name__)

global_gaze_data = None
previous_position = None
is_tracking = False
gaze_buffer = deque(maxlen=5)  
threshold_distance = 30

def gaze_data_callback(gaze_data):
    global global_gaze_data
    global_gaze_data = gaze_data

def subscribe_to_gaze_data(eyetracker):
    print("INFO: Subscribing to gaze data for eye tracker with serial number {0}.".format(eyetracker.serial_number))
    eyetracker.subscribe_to(tr.EYETRACKER_GAZE_DATA, gaze_data_callback, as_dictionary=True)

def unsubscribe_from_gaze_data(eyetracker):
    print("INFO: Unsubscribing from gaze data for eye tracker with serial number {0}.".format(eyetracker.serial_number))
    eyetracker.unsubscribe_from(tr.EYETRACKER_GAZE_DATA, gaze_data_callback)

def keep_off_corners(x, y, screen_w, screen_h):
    """
    Limits a point to [1, width-2] x [1, height-2]. pyautogui's fail-safe
    raises on any of the four corners of the screen, which is how the user
    stops it by moving the mouse there; a gaze off the screen (looking at the
    keyboard) must not put the cursor there instead and end the tracking.
    """
    return min(max(x, 1), screen_w - 2), min(max(y, 1), screen_h - 2)

def smooth_move_to(x, y, previous_x, previous_y, screen_size, smoothing=0.5):
    target_x, target_y = keep_off_corners(previous_x + (x - previous_x) * smoothing,
                                          previous_y + (y - previous_y) * smoothing, *screen_size)
    pyautogui.moveTo(target_x, target_y)
    return target_x, target_y

def distance(point1, point2):
    """Helper function to calculate the distance between two points."""
    return math.sqrt((point1[0] - point2[0]) ** 2 + (point1[1] - point2[1]) ** 2)

def track_gaze(session):
    global previous_position

    found_eyetrackers = tr.find_all_eyetrackers()
    if len(found_eyetrackers) == 0:
        message = "No eye trackers found."
        logger.warning(message)
        session.add_error(message)
        return

    eyetracker = found_eyetrackers[0]
    subscribe_to_gaze_data(eyetracker)
    # Unsubscribed whatever ends the loop: Stop, the user's fail-safe, an error.
    try:
        screen_size = pyautogui.size()
        screen_w, screen_h = screen_size

        while is_tracking:
            if global_gaze_data:
                gaze_point = global_gaze_data['left_gaze_point_on_display_area']
                if not math.isnan(gaze_point[0]) and not math.isnan(gaze_point[1]):
                    screen_x = screen_w * gaze_point[0]
                    screen_y = screen_h * gaze_point[1]
                    gaze_buffer.append((screen_x, screen_y))

                    if len(gaze_buffer) == gaze_buffer.maxlen:
                        avg_x = sum([g[0] for g in gaze_buffer]) / gaze_buffer.maxlen
                        avg_y = sum([g[1] for g in gaze_buffer]) / gaze_buffer.maxlen

                        if previous_position is None:
                            previous_position = (avg_x, avg_y)

                        if distance(previous_position, (avg_x, avg_y)) > threshold_distance:
                            previous_position = smooth_move_to(avg_x, avg_y, previous_position[0], previous_position[1],
                                                               screen_size)

            time.sleep(0.01)
    finally:
        unsubscribe_from_gaze_data(eyetracker)

def prepare_eye_tracking():
    """
    Arms the tracker and clears the previous session's leftovers. Called by
    session_manager before the capturer thread exists: start_eye_tracking used
    to set is_tracking = True itself, so a Stop landing before the thread got
    scheduled was overwritten and the thread then ran forever.
    """
    global is_tracking, previous_position, global_gaze_data
    is_tracking = True
    previous_position = None
    global_gaze_data = None
    gaze_buffer.clear()


def start_eye_tracking(session):
    track_gaze(session)

def stop_eye_tracking():
    global is_tracking
    is_tracking = False
