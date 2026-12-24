#!/bin/sh
# Times the headset's frame with each debug.xrviewer.solids setting given (label=bits ...): our own timer's mean, which leaves
# out what the driver does between passes, then the headset's own figures (App the whole of the GPU's time, the frames shown, the clocks), from the fixed eye (engineFixedEye), with
# the proximity sensor held so the headset can lie on the desk. The model must be open in VS Code and showing in the headset.
#   ./timing.sh none=32 tray=1024 lid=2048 all=0
# The view stays fixed afterwards, for the next run, till `./timing.sh release`. The sensor stays held (as the "headset stays awake" task
# has it: let go, a headset lying on the desk sleeps and locks, and only its wearer can unlock it), till "headset sleeps normally".
export ANDROID_SERIAL=$(adb devices -l | awk '/model:Quest/ {print $1; exit}')
[ -n "$ANDROID_SERIAL" ] || { echo "no Quest is connected"; exit 1; }
say() { adb shell "setprop debug.xrviewer.say '$1'"; }
if [ "$1" = release ]; then
	adb shell setprop debug.xrviewer.fixed 0
	say "The headset is yours again"
	exit
fi
if adb shell dumpsys window | grep -q isKeyguardShowing=true; then echo "the headset is locked: whoever has it must unlock it"; exit 1; fi
[ -n "$(adb shell pidof com.isopodlabs.xrviewer)" ] || { echo "xrviewer is not running"; exit 1; }
adb shell am broadcast -a com.oculus.vrpowermanager.prox_close >/dev/null
adb shell setprop debug.xrviewer.fixed 1
say "Timing from a fixed view: leave the headset where it is"
sleep 3
for pair in "$@"; do
	label=${pair%%=*}; bits=${pair#*=}
	adb shell setprop debug.xrviewer.solids "$bits"
	sleep 11		# (the log's mean is over 5 s windows: one whole window after the change)
	log=$(adb logcat -d)
	printf '%-14s %8s  %s  %s\n' "$label" "$bits" "$(echo "$log" | grep 'TEMP-DEBUG solids.*rest of the frame' | tail -1 | sed 's/.*frame //')" \
		"$(echo "$log" | grep 'VrApi.*App=' | tail -6 | sed 's/.*FPS=\([0-9]*\).*GPU=[^,]*,[0-9]*\/\([0-9]*\)MHz.*App=\([0-9.]*\)ms.*/\1 \2 \3/' | awk '{f+=$1; c=$2; a+=$3; n++} END {if (n) printf "App %.2f ms, %.0f fps, GPU %s MHz", a/n, f/n, c}')"
done
adb shell setprop debug.xrviewer.solids 0
say "Timing done (the view stays fixed)"
