#!/bin/bash

BASE_DIR="/Users/rynt/desktop/auto"
mkdir -p "$BASE_DIR"

LAST_SEC=-1

is_screen_locked() {
    ioreg -n Root -d1 -a | grep -q CGSSessionScreenIsLocked
}

while true; do
    SEC=$((10#$(date +%S)))

    if (( SEC % 10 == 0 && SEC != LAST_SEC )); then
        LAST_SEC=$SEC

        # 锁屏时跳过本次截图
        if is_screen_locked; then
            sleep 0.1
            continue
        fi

        GROUP=$((10#$(date +%d) / 10))
        DIR="$BASE_DIR/$(date +%Y-%m)_$GROUP"

        MAIN_DIR="$DIR/main"
        SEC_DIR="$DIR/sec"
        mkdir -p "$MAIN_DIR" "$SEC_DIR"

        TIME_NOW=$(date +%Y-%m-%d_%H-%M-%S)

        # 主屏截图
        if screencapture -x -C -D1 -t jpg "$MAIN_DIR/${TIME_NOW}_main.jpg"; then
            sips -s formatOptions 50 "$MAIN_DIR/${TIME_NOW}_main.jpg" \
                --out "$MAIN_DIR/${TIME_NOW}_main.jpg" >/dev/null
        fi

        # 副屏截图
        if screencapture -x -C -D2 -t jpg "$SEC_DIR/${TIME_NOW}_sec.jpg"; then
            sips -s formatOptions 50 "$SEC_DIR/${TIME_NOW}_sec.jpg" \
                --out "$SEC_DIR/${TIME_NOW}_sec.jpg" >/dev/null
        fi
    fi

    sleep 0.1
done