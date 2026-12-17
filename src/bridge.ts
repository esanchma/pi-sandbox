// The small in-sandbox supervisor preserves the TTY and Linux parent-death signals.
// Arguments are passed separately, never interpolated.
export const bridge = String.raw`
socat=$1; setpriv=$2; socket=$3; log=$4
shift 4
"$setpriv" --pdeathsig TERM env -u OSC7577_TOKEN -u PI_SANDBOX_OSC7577_TOKEN -u PI_SANDBOX_OSC7577_FAKE -u PI_SANDBOX_OSC7577_PROMPT -u PI_SANDBOX_OSC7577_EXTENSION "$socat" TCP-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork "UNIX-CONNECT:$socket" >> "$log" 2>&1 &
bridge=$!
app=""
trap 'if [[ -n $app ]]; then kill -TERM "$app" 2>/dev/null || :; wait "$app" 2>/dev/null || :; fi; kill -TERM "$bridge" 2>/dev/null || :; wait "$bridge" 2>/dev/null || :' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ready=false
for ((i=0; i<50; i++)); do
  if ( : </dev/tcp/127.0.0.1/3128 ) 2>/dev/null; then ready=true; break; fi
  if ! kill -0 "$bridge" 2>/dev/null; then break; fi
  sleep 0.1
done
if [[ $ready != true ]]; then
  printf 'Could not start the proxy bridge.\n' >&2
  exit 1
fi
"$setpriv" --pdeathsig TERM env --default-signal=INT --default-signal=QUIT "$@" <&0 &
app=$!
wait "$app"
status=$?
app=""
exit "$status"
`;
