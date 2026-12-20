set -e
python3 "$TOUR_SRC/render.py" film >finalfilm.log
ffprobe -v error -show_entries stream=nb_frames,duration picture.mp4
ffmpeg -y -loglevel warning -i picture.mp4 -i narration.wav -f ffmetadata -i chapters.txt -i ../Flows.srt -map 0:v -map 1:a -map 3:s -map_chapters 2 -map_metadata 2 -c:v copy -af 'highpass=f=65,aresample=48000,alimiter=limit=0.87:level=false:latency=1' -c:a aac -b:a 128k -ar 48000 -metadata:s:a:0 language=eng -metadata:s:a:0 title='English narration' -c:s mov_text -metadata:s:s:0 language=eng -movflags +faststart ../Flows.mp4
