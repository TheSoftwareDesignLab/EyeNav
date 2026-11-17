#!/bin/bash

SRC_FILE="commands.json"
EXT_DIR="extension"

cp "$SRC_FILE" "$EXT_DIR/commands.json"

echo "commands.json copied to $EXT_DIR/"