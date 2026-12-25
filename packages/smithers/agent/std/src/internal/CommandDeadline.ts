/**
 * POSIX shell watchdog shared by container commands. Run "$@" with a
 * deadline of __smithers_d seconds, preserving stdin. On return __smithers_c
 * holds the command status and __smithers_e distinguishes deadline from exit.
 * Requires sleep. Without process groups only the direct child can be stopped.
 *
 * @since 1.0.0
 */

/**
 * Build the watchdog with a grace period between TERM and KILL.
 *
 * @private
 * @since 1.0.0
 */
export const commandDeadline = (graceSeconds: number): ReadonlyArray<string> => [
  // A background job's standard input is /dev/null unless it is given one
  // explicitly, so the command takes the script's through descriptor 3.
  `exec 3<&0`,
  // A shell starts a background job with SIGINT and SIGQUIT ignored, and
  // GNU timeout keeps them ignored; GNU env puts them back.
  `env --default-signal=INT,QUIT true >/dev/null 2>&1 && set -- env --default-signal=INT,QUIT "$@"`,
  `__smithers_g=-`,
  `if timeout --preserve-status -k 1 1 true >/dev/null 2>&1; then`,
  // Its own deadline is the grace later, so the watchdog's, which records
  // that it fired, always comes first.
  `  set -- timeout -k ${graceSeconds} "$((__smithers_d + ${graceSeconds}))" "$@"`,
  `elif command -v setsid >/dev/null 2>&1; then`,
  `  set -- setsid "$@"`,
  `else`,
  `  __smithers_g=`,
  `fi`,
  `"$@" <&3 3<&- &`,
  `__smithers_p=$!`,
  `exec 3<&-`,
  // The command's process group where it has one of its own, else the command.
  `__smithers_k() { kill -"$1" "$__smithers_g$__smithers_p" 2>/dev/null; }`,
  // The watchdog's status is the record of the deadline: 3 once it fired,
  // anything else when the command ended first and the script stopped it.
  `(`,
  `  trap 'kill "$__smithers_s" 2>/dev/null; exit "$__smithers_t"' TERM`,
  `  __smithers_t=0`,
  `  sleep "$__smithers_d" & __smithers_s=$!`,
  `  wait "$__smithers_s" || exit 0`,
  `  __smithers_t=3`,
  `  __smithers_k TERM`,
  `  sleep ${graceSeconds} & __smithers_s=$!`,
  `  wait "$__smithers_s"`,
  `  __smithers_k KILL`,
  `  exit 3`,
  `) </dev/null >/dev/null 2>&1 &`,
  `__smithers_w=$!`,
  `trap '__smithers_i=1; __smithers_k TERM; sleep ${graceSeconds}; __smithers_k KILL' TERM HUP INT`,
  // A signal the trap answers ends a wait early, so wait until the command
  // itself has ended. Job notices go nowhere: standard error is the command's.
  `__smithers_i=1`,
  `while [ "$__smithers_i" = 1 ]; do __smithers_i=0; wait "$__smithers_p" 2>/dev/null; __smithers_c=$?; done`,
  `trap - TERM HUP INT`,
  `{ kill "$__smithers_w"; wait "$__smithers_w"; } 2>/dev/null`,
  `[ $? = 3 ] && __smithers_e=deadline || __smithers_e=exited`
]
