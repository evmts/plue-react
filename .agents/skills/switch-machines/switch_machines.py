#!/usr/bin/env python3
"""switch-machines: Transfer Codex chat + uncommitted edits between Macs."""
import argparse, fcntl, json, os, re, socket, stat, subprocess, sys, time, uuid
from pathlib import Path

VERSION = 1
DIFF_OPTS = ["--no-ext-diff", "--no-renames", "--no-textconv", "--no-color"]
SECRET_RE = [re.compile(p) for p in [
    r'sk-[A-Za-z0-9]{20,}', r'ghp_[A-Za-z0-9]{36,}', r'gho_[A-Za-z0-9]{36,}',
    r'-----BEGIN [A-Z ]*PRIVATE KEY-----', r'AKIA[0-9A-Z]{16}',
    r'(?i)bearer\s+[A-Za-z0-9\-._~+/]{20,}',
    r'(?i)(?:api[_-]?key|secret[_-]?key)\s*[=:]\s*["\']?\S{16,}']]
SENS_FILE = re.compile(
    r'(?i)(\.env(\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|id_(rsa|ed25519|dsa|ecdsa)'
    r'|/\.netrc$|/\.npmrc$|/\.pypirc$|/\.aws/|/\.ssh/)')

def die(msg): print(f"error: {msg}", file=sys.stderr); sys.exit(1)
def warn(msg): print(f"warning: {msg}", file=sys.stderr)
def info(msg): print(msg, file=sys.stderr)
def has_secrets(t): return any(p.search(t) for p in SECRET_RE)
def is_sensitive(p): return bool(SENS_FILE.search("/" + p))

def safe_path(base, rel):
    b, f = os.path.normpath(base), os.path.normpath(os.path.join(base, rel))
    return f if (f == b or f.startswith(b + os.sep)) else None

def git(*args, cwd=None, check=True, stdin_data=None):
    inp = stdin_data.encode("utf-8") if isinstance(stdin_data, str) else stdin_data
    r = subprocess.run(["git"] + list(args), capture_output=True, cwd=cwd, input=inp)
    stdout = r.stdout.decode("utf-8") if r.stdout else ""
    stderr = r.stderr.decode("utf-8", errors="replace") if r.stderr else ""
    if check and r.returncode != 0:
        die(f"git {args[0]}: {stderr.strip()}")
    r.stdout = stdout; r.stderr = stderr
    return r

def get_state_dir(toplevel):
    gd = git("rev-parse", "--absolute-git-dir", cwd=toplevel).stdout.strip()
    d = os.path.join(gd, "switch-machines")
    os.makedirs(d, mode=0o700, exist_ok=True)
    return d

def secure_write(path, data):
    tmp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w") as f: json.dump(data, f, indent=2)
        os.rename(tmp, path)
    except BaseException:
        try: os.unlink(tmp)
        except OSError: pass
        raise

def secure_read(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, json.JSONDecodeError): return None

def lock_path(sd): return os.path.join(sd, "lock.json")
def receipt_path(sd, bid): return os.path.join(sd, f"receipt-{bid}.json")

def read_lock(sd):
    lp = lock_path(sd)
    if not os.path.exists(lp): return None
    data = secure_read(lp)
    if data is None and os.path.exists(lp):
        die(f"Corrupt lock file: {lp} — inspect and remove manually")
    return data

def acquire_lock(sd, data):
    lp = lock_path(sd)
    if os.path.exists(lp):
        ex = read_lock(sd) or {}
        die(f"Locked: {ex.get('direction')} bundle={ex.get('bundle_id')} "
            f"host={ex.get('host')}. Use 'unlock' if done.")
    secure_write(lp, data)

def release_lock(sd):
    lp = lock_path(sd)
    try: os.remove(lp)
    except FileNotFoundError: pass

def detect_worktree(path):
    p = str(Path(path).resolve())
    r = git("rev-parse", "--show-toplevel", cwd=p, check=False)
    if r.returncode != 0: die(f"Not a git repo: {p}")
    top = str(Path(r.stdout.strip()).resolve())
    if os.path.exists(os.path.join(top, ".gitmodules")):
        die("Submodules not supported")
    branch = git("branch", "--show-current", cwd=top).stdout.strip()
    if not branch: die("Detached HEAD not supported")
    head = git("rev-parse", "HEAD", cwd=top).stdout.strip()
    s_dir = str(Path.home() / "s")
    project = None
    if top.startswith(s_dir + os.sep):
        parts = top[len(s_dir)+1:].split(os.sep)
        if len(parts) >= 2: project = parts[0]
    if not project: project = Path(top).name
    return {"toplevel": top, "project": project, "branch": branch,
            "head": head, "head_short": head[:10]}

# --- Chat ---
def extract_chat(thread, expected_cwd):
    cwd = thread.get("cwd", "")
    if cwd and os.path.realpath(cwd) != os.path.realpath(expected_cwd):
        die(f"Thread cwd mismatch: {cwd} vs {expected_cwd}")
    st = thread.get("status", {}).get("type", "")
    if st and st not in ("completed", "notLoaded"):
        die(f"Thread status '{st}': pause the session first")
    history = []
    for turn in thread.get("turns", []):
        if turn.get("status") != "completed":
            die("Incomplete turns found; pause the session first")
        if turn.get("itemsView") != "full":
            die("Truncated turns; not supported")
        for item in turn.get("items", []):
            it = item.get("type")
            if it == "userMessage":
                parts = item.get("content", [])
                if any(isinstance(p, dict) and p.get("type") not in ("text",)
                       for p in parts if isinstance(p, dict)):
                    die("User turn contains non-text content (image/file/tool); not supported")
                text = "\n".join(p["text"] for p in parts
                                 if isinstance(p, dict) and p.get("type") == "text" and p.get("text"))
                if not text: continue
                if has_secrets(text): die("User turn contains potential secrets")
                history.append({"role": "user", "text": text})
            elif it == "agentMessage":
                text = item.get("text", "")
                if not text: continue
                if has_secrets(text): die("Assistant turn contains potential secrets")
                history.append({"role": "assistant", "text": text})
    if not history: die("No usable chat turns in thread")
    return history

# --- Codex RPC ---
class CodexRPC:
    def __init__(self): self.proc = None; self._id = 0
    def start(self):
        try:
            self.proc = subprocess.Popen(["codex", "app-server"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except FileNotFoundError: die("codex CLI not found")
    def _send(self, o):
        self.proc.stdin.write(json.dumps(o).encode() + b"\n"); self.proc.stdin.flush()
    def _recv(self, rid):
        while True:
            line = self.proc.stdout.readline()
            if not line: die("Codex RPC: EOF")
            line = line.strip()
            if not line: continue
            try: msg = json.loads(line)
            except json.JSONDecodeError: continue
            if msg.get("id") == rid:
                if "error" in msg: die(f"Codex {msg.get('error')}")
                return msg.get("result", {})
    def call(self, method, params=None):
        self._id += 1
        req = {"jsonrpc": "2.0", "id": self._id, "method": method}
        if params is not None: req["params"] = params
        self._send(req); return self._recv(self._id)
    def notify(self, method, params=None):
        m = {"jsonrpc": "2.0", "method": method}
        if params is not None: m["params"] = params
        self._send(m)
    def initialize(self):
        self.call("initialize", {"clientInfo": {"name": "switch_machines", "version": "1"},
                                  "capabilities": {"experimentalApi": True}})
        self.notify("initialized")
    def read_thread(self, tid):
        return self.call("thread/read", {"threadId": tid, "includeTurns": True}).get("thread", {})
    def start_thread(self, cwd):
        return self.call("thread/start",
            {"cwd": cwd, "approvalPolicy": "never", "sandbox": "read-only"}).get("thread", {})
    def inject_items(self, tid, items):
        return self.call("thread/inject_items", {"threadId": tid, "items": items})
    def close(self):
        if self.proc:
            try: self.proc.stdin.close(); self.proc.wait(timeout=5)
            except Exception: self.proc.kill()

# --- Git state ---
def _check_path_safe(rel, toplevel):
    """Common path safety checks for tracked and untracked paths."""
    if os.path.isabs(rel): die(f"Absolute path rejected: {rel}")
    if ".." in rel.split(os.sep): die(f"Path with .. rejected: {rel}")
    segs = rel.split(os.sep)
    for s in segs:
        if s.lower() == ".git": die(f"Path contains .git: {rel}")
    if is_sensitive(rel): die(f"Sensitive path: {rel}")
    fp = safe_path(toplevel, rel)
    if not fp: die(f"Unsafe path: {rel}")
    if os.path.islink(fp): die(f"Symlink: {rel}")
    for i in range(1, len(segs)):
        ancestor = os.path.join(toplevel, *segs[:i])
        if os.path.islink(ancestor):
            die(f"Symlink ancestor {os.sep.join(segs[:i])} for {rel}")
    return fp

def _check_tracked_paths(toplevel):
    """Reject symlinks, submodules, conflicts, sensitive, .git, modes in staged+unstaged."""
    for cached_flag in (["--cached"], []):
        raw = git("diff", *cached_flag, "--raw", "-z", "--no-renames", cwd=toplevel).stdout
        for m in re.finditer(r':(\d{6}) (\d{6}) ', raw):
            old_mode, new_mode = m.group(1), m.group(2)
            if new_mode in ("120000", "160000"):
                die(f"Symlink or submodule mode {new_mode} in diff")
            if old_mode in ("120000", "160000"):
                die(f"Symlink or submodule mode {old_mode} in diff")
    r = git("diff", "--cached", "--name-only", "-z", "--no-renames", cwd=toplevel)
    r2 = git("diff", "--name-only", "-z", "--no-renames", cwd=toplevel)
    paths = set(p for p in (r.stdout + r2.stdout).split("\0") if p)
    for rel in paths:
        _check_path_safe(rel, toplevel)
    rc = git("diff", "--name-only", "--diff-filter=U", "-z", cwd=toplevel, check=False)
    conflicts = [p for p in rc.stdout.split("\0") if p]
    if conflicts: die(f"Unresolved conflicts: {', '.join(conflicts[:5])}")

def capture_git_state(toplevel):
    _check_tracked_paths(toplevel)
    staged = git("diff", "--cached", *DIFF_OPTS, cwd=toplevel).stdout
    unstaged = git("diff", *DIFF_OPTS, cwd=toplevel).stdout
    for label, patch in [("Staged", staged), ("Unstaged", unstaged)]:
        if re.search(r'^Binary files ', patch, re.M):
            die(f"{label} changes include binary files; commit them first")
        if has_secrets(patch): die(f"{label} patch contains potential secrets")
        if "\r" in patch: die(f"{label} patch contains CR; normalize line endings first")
    r = git("ls-files", "--others", "--exclude-standard", "-z", cwd=toplevel)
    untracked = {}
    for rel in (f for f in r.stdout.split("\0") if f):
        fp = _check_path_safe(rel, toplevel)
        if not os.path.isfile(fp): die(f"Untracked non-regular file: {rel}")
        st = os.lstat(fp)
        if st.st_mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH):
            die(f"Executable untracked file: {rel}")
        raw = Path(fp).read_bytes()
        if b"\x00" in raw[:8192]: die(f"Binary untracked file: {rel}")
        try: text = raw.decode("utf-8")
        except UnicodeDecodeError: die(f"Non-UTF-8 untracked file: {rel}")
        if "\r" in text: die(f"CR in untracked file: {rel}")
        if has_secrets(text): die(f"Secrets in untracked file: {rel}")
        untracked[rel] = text
    return {"staged_patch": staged, "unstaged_patch": unstaged, "untracked": untracked}

def apply_git_state(toplevel, state):
    for rel in state.get("untracked", {}):
        fp = _check_path_safe(rel, toplevel)
        if os.path.exists(fp) or os.path.islink(fp): die(f"Would clobber: {rel}")
    if state.get("staged_patch"):
        git("apply", "--index", cwd=toplevel, stdin_data=state["staged_patch"])
    if state.get("unstaged_patch"):
        git("apply", cwd=toplevel, stdin_data=state["unstaged_patch"])
    for rel, content in state.get("untracked", {}).items():
        fp = safe_path(toplevel, rel)
        parent = os.path.dirname(fp)
        if parent != toplevel:
            os.makedirs(parent, exist_ok=True)
            rp = os.path.realpath(parent); rb = os.path.realpath(toplevel)
            if not (rp == rb or rp.startswith(rb + os.sep)):
                die(f"Symlink traversal: {rel}")
        fd = os.open(fp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        with os.fdopen(fd, "w") as f: f.write(content)

def verify_frozen_state(toplevel, receipt):
    cs = git("diff", "--cached", *DIFF_OPTS, cwd=toplevel).stdout
    cu = git("diff", *DIFF_OPTS, cwd=toplevel).stdout
    if cs != receipt.get("staged_patch", ""):
        die("Staged changes differ from frozen snapshot — source was modified")
    if cu != receipt.get("unstaged_patch", ""):
        die("Unstaged changes differ from frozen snapshot — source was modified")
    for rel, content in receipt.get("untracked", {}).items():
        fp = safe_path(toplevel, rel)
        if not fp or not os.path.isfile(fp):
            die(f"Frozen untracked file missing: {rel}")
        if Path(fp).read_text() != content:
            die(f"Frozen untracked file modified: {rel}")

def reverse_git_state(toplevel, state):
    for rel, expected in state.get("untracked", {}).items():
        fp = _check_path_safe(rel, toplevel)
        if not os.path.isfile(fp):
            die(f"Cannot reverse: untracked file missing: {rel}")
        if Path(fp).read_bytes() != expected.encode("utf-8"):
            die(f"Cannot reverse: untracked file changed: {rel}")
    for rel, expected in state.get("untracked", {}).items():
        fp = _check_path_safe(rel, toplevel)
        if Path(fp).read_bytes() != expected.encode("utf-8"):
            die(f"Cannot reverse: untracked file changed on recheck: {rel}")
        os.unlink(fp)
    if state.get("unstaged_patch"):
        git("apply", "-R", cwd=toplevel, stdin_data=state["unstaged_patch"])
    if state.get("staged_patch"):
        git("update-index", "--refresh", cwd=toplevel, check=False)
        git("apply", "--index", "-R", cwd=toplevel, stdin_data=state["staged_patch"])

# --- Commands ---
def cmd_export(args):
    if not args.to or not args.to.strip(): die("--to must be nonempty")
    wt = detect_worktree(args.path)
    top, sd = wt["toplevel"], get_state_dir(wt["toplevel"])
    info(f"{wt['project']}  {wt['branch']}  {wt['head_short']}")
    lock = read_lock(sd)
    parent_receipt = None
    if args.parent:
        if not lock or lock.get("direction") != "apply":
            die("--parent requires an active apply lock on this worktree")
        if lock["bundle_id"] != args.parent:
            die(f"Apply lock is bundle {lock['bundle_id']}, not {args.parent}")
        parent_receipt = secure_read(receipt_path(sd, args.parent))
        if not parent_receipt:
            die(f"No receipt for parent bundle {args.parent}")
        parent_tid = parent_receipt.get("applied_thread_id")
        if not parent_tid:
            die("Parent receipt has no applied_thread_id")
        if args.thread_id != parent_tid:
            die(f"--thread-id {args.thread_id} != parent applied_thread_id {parent_tid}")
        if args.to != parent_receipt.get("source_host", ""):
            die(f"--to {args.to} != parent source_host {parent_receipt.get('source_host')}")
    elif lock:
        die(f"Locked: {lock['direction']} bundle={lock['bundle_id']}. Unlock first.")
    info("Capturing git state...")
    gs = capture_git_state(top)
    info(f"Reading thread {args.thread_id}...")
    rpc = CodexRPC()
    try:
        rpc.start(); rpc.initialize()
        thread = rpc.read_thread(args.thread_id)
        chat = extract_chat(thread, top)
        info(f"{len(chat)} turns extracted")
    finally: rpc.close()
    if parent_receipt:
        parent_chat = parent_receipt.get("chat_history", [])
        chat = parent_chat + chat
        info(f"Prepended {len(parent_chat)} parent turns -> {len(chat)} total")
    bid = uuid.uuid4().hex[:12]
    bundle = {"version": VERSION, "id": bid, "parent_id": args.parent,
              "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
              "source_host": socket.gethostname(), "dest_host": args.to,
              "project": wt["project"], "branch": wt["branch"], "head": wt["head"],
              "head_short": wt["head_short"], "source_thread_id": args.thread_id,
              "chat_history": chat, **gs}
    out = os.path.join(os.path.abspath(args.output), f"switch-{wt['project']}-{bid}.json")
    out_real = os.path.realpath(out); top_real = os.path.realpath(top)
    if out_real.startswith(top_real + os.sep):
        die("Output path is inside worktree; use a private --output directory")
    secure_write(out, bundle)
    secure_write(receipt_path(sd, bid), bundle)
    secure_write(lock_path(sd), {"bundle_id": bid, "direction": "export", "to": args.to,
                  "host": socket.gethostname(), "pid": os.getpid(),
                  "timestamp": bundle["timestamp"]})
    info(f"\nBundle: {out}")
    info(f"Review the bundle, then transfer to {args.to} and apply with --path.")
    print(out)

def _validate_bundle(bundle):
    for key in ("id", "project", "branch", "head", "source_host", "dest_host",
                "chat_history"):
        if key not in bundle: die(f"Bundle missing field: {key}")
    bid = bundle["id"]
    if not re.fullmatch(r'[0-9a-f]{12}', bid): die(f"Invalid bundle id: {bid}")
    if not bundle["source_host"]: die("Bundle has empty source_host")
    if not bundle["dest_host"]: die("Bundle has empty dest_host")
    if not bundle["chat_history"]: die("Bundle has empty chat_history")
    pid = bundle.get("parent_id")
    if pid and not re.fullmatch(r'[0-9a-f]{12}', pid): die(f"Invalid parent id: {pid}")

def cmd_apply(args):
    bundle = secure_read(args.bundle)
    if not bundle: die(f"Cannot read bundle: {args.bundle}")
    if bundle.get("version", 0) > VERSION: die("Unsupported bundle version")
    _validate_bundle(bundle)
    bid, project, branch = bundle["id"], bundle["project"], bundle["branch"]
    if bundle["dest_host"] != socket.gethostname():
        die(f"Bundle is for {bundle['dest_host']}, not {socket.gethostname()}")
    info(f"Bundle {bid} from {bundle['source_host']}")
    wt = detect_worktree(args.path)
    top, sd = wt["toplevel"], get_state_dir(wt["toplevel"])
    if wt["branch"] != branch: die(f"Branch mismatch: {wt['branch']} vs {branch}")
    if wt["head"] != bundle["head"]:
        die(f"HEAD mismatch: {wt['head_short']} vs {bundle['head_short']}")
    existing = secure_read(receipt_path(sd, bid))
    lock = read_lock(sd)
    if existing and existing.get("applied_thread_id"):
        if lock and lock.get("direction") == "apply" and lock.get("bundle_id") == bid:
            tid = existing["applied_thread_id"]
            info(f"Already applied (active). Resume:  codex resume {tid}")
            print(tid); return
        die(f"Receipt for {bid} exists but no matching active apply lock")
    parent_id = bundle.get("parent_id")
    if parent_id:
        if not lock or lock.get("direction") != "export":
            die("Return requires an active export lock on destination")
        if lock.get("bundle_id") != parent_id:
            die(f"Export lock is bundle {lock['bundle_id']}, not parent {parent_id}")
        if bundle["source_host"] != lock.get("to", ""):
            die(f"Bundle source_host {bundle['source_host']} != lock to {lock.get('to')}")
        if bundle["dest_host"] != lock.get("host", ""):
            die(f"Bundle dest_host {bundle['dest_host']} != lock host {lock.get('host')}")
        parent_receipt = secure_read(receipt_path(sd, parent_id))
        if not parent_receipt: die(f"No receipt for parent {parent_id}")
        parent_chat = parent_receipt.get("chat_history", [])
        incoming_chat = bundle.get("chat_history", [])
        if len(incoming_chat) < len(parent_chat):
            die("Return bundle chat shorter than parent — history lost")
        for i, turn in enumerate(parent_chat):
            if i >= len(incoming_chat) or incoming_chat[i] != turn:
                die(f"Return bundle chat diverges from parent at turn {i}")
        info("Verifying frozen state...")
        verify_frozen_state(top, parent_receipt)
        frozen_gs = capture_git_state(top)
        for k in ("staged_patch", "unstaged_patch", "untracked"):
            expect = parent_receipt.get(k, "" if k != "untracked" else {})
            if frozen_gs[k] != expect:
                die(f"Frozen {k} differs from parent receipt")
        src_tid = parent_receipt.get("source_thread_id")
        if src_tid:
            info(f"Verifying frozen source thread {src_tid}...")
            rpc = CodexRPC()
            try:
                rpc.start(); rpc.initialize()
                thr = rpc.read_thread(src_tid)
                thr_cwd = thr.get("cwd", "")
                if not thr_cwd: die("Frozen source thread has no cwd")
                if os.path.realpath(thr_cwd) != os.path.realpath(top):
                    die(f"Frozen source thread cwd mismatch: {thr_cwd}")
                visible = extract_chat(thr, top)
                if len(visible) > len(parent_chat):
                    die("Frozen source thread has new turns since export")
                for i, t in enumerate(visible):
                    end_idx = len(parent_chat) - len(visible) + i
                    if end_idx < 0 or parent_chat[end_idx] != t:
                        die(f"Frozen thread chat mismatch at visible turn {i}")
            finally: rpc.close()
    else:
        r = git("status", "--porcelain", cwd=top)
        if r.stdout.strip():
            die(f"Destination not clean:\n{r.stdout.strip()[:500]}")
        if lock: die(f"Destination locked: {lock.get('bundle_id')}. Unlock first.")
    # Persist pending BEFORE any mutation
    pending = {"bundle_id": bid, "direction": "pending-apply",
               "host": socket.gethostname(), "pid": os.getpid(),
               "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    secure_write(lock_path(sd), pending)
    secure_write(receipt_path(sd, bid), bundle)
    if parent_id:
        info("Reversing prior state...")
        reverse_git_state(top, parent_receipt)
    info("Applying git state...")
    gs = {"staged_patch": bundle.get("staged_patch", ""),
          "unstaged_patch": bundle.get("unstaged_patch", ""),
          "untracked": bundle.get("untracked", {})}
    apply_git_state(top, gs)
    applied_gs = capture_git_state(top)
    for k in ("staged_patch", "unstaged_patch", "untracked"):
        if applied_gs[k] != gs.get(k, "" if k != "untracked" else {}):
            die(f"Post-apply {k} does not match bundle — state inconsistent")
    new_tid = None
    chat = bundle.get("chat_history", [])
    if chat:
        info(f"Injecting {len(chat)} turns...")
        rpc = CodexRPC()
        try:
            rpc.start(); rpc.initialize()
            thr = rpc.start_thread(top)
            new_tid = thr.get("id")
            if not new_tid: die("thread/start returned no id")
            items = []
            for t in chat:
                if t["role"] == "user":
                    items.append({"type": "message", "role": "user",
                                  "content": [{"type": "input_text", "text": t["text"]}]})
                else:
                    items.append({"type": "message", "role": "assistant",
                                  "content": [{"type": "output_text", "text": t["text"]}]})
            rpc.inject_items(new_tid, items)
            vt = rpc.read_thread(new_tid)
            if vt.get("id") != new_tid:
                die(f"Thread id mismatch: expected {new_tid}, got {vt.get('id')}")
            vt_cwd = vt.get("cwd", "")
            if not vt_cwd: die("New thread has no cwd")
            if os.path.realpath(vt_cwd) != os.path.realpath(top):
                die(f"Thread cwd mismatch: {vt_cwd} vs {top}")
            info(f"Thread {new_tid} ready (verify model recall after resume)")
        finally: rpc.close()
    receipt_data = dict(bundle); receipt_data["applied_thread_id"] = new_tid
    secure_write(receipt_path(sd, bid), receipt_data)
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    secure_write(lock_path(sd), {"bundle_id": bid, "direction": "apply",
                  "host": socket.gethostname(), "pid": os.getpid(), "timestamp": ts})
    info("\nApplied.")
    if new_tid: info(f"Resume:  cd '{top}' && codex resume {new_tid}"); print(new_tid)
    info(f"Return:  export --path '{top}' --output <DIR> --thread-id <TID> "
         f"--to {bundle['source_host']} --reviewed --parent {bid}")

def cmd_status(args):
    wt = detect_worktree(args.path or os.getcwd())
    sd = get_state_dir(wt["toplevel"])
    info(f"{wt['project']}  {wt['branch']}  {wt['head_short']}")
    lock = read_lock(sd)
    if not lock: info("No active session."); return
    info(f"Lock: {lock['direction']}  bundle={lock['bundle_id']}  "
         f"host={lock.get('host')}  to={lock.get('to', '-')}")
    info(f"Time: {lock.get('timestamp')}")

def cmd_unlock(args):
    wt = detect_worktree(args.path or os.getcwd())
    sd = get_state_dir(wt["toplevel"])
    lock = read_lock(sd)
    if not lock: info("No lock."); return
    info(f"Removing: {lock['direction']} bundle={lock['bundle_id']}")
    release_lock(sd); info("Unlocked.")

def _print_chat(chat):
    for t in chat:
        print(f"{'USER' if t['role']=='user' else 'ASSISTANT'}:"); print(t["text"]); print()

def cmd_show(args):
    data = secure_read(args.file)
    if not data: die(f"Cannot read: {args.file}")
    chat = data.get("chat_history", [])
    info(f"Bundle {data.get('id','?')}  {len(chat)} turns"); _print_chat(chat)

def cmd_review(args):
    data = secure_read(args.file)
    if not data: die(f"Cannot read: {args.file}")
    info(f"Bundle {data.get('id','?')}  {data.get('project','?')}/{data.get('branch','?')}"
         f"  head={data.get('head_short','?')}  {data.get('source_host','?')}->{data.get('dest_host','?')}")
    if data.get("parent_id"): info(f"Parent: {data['parent_id']}")
    for key, label in [("staged_patch","STAGED"),("unstaged_patch","UNSTAGED")]:
        v = data.get(key, "")
        if v: info(f"\n--- {label} ({len(v)}B) ---"); print(v)
    for rel, content in data.get("untracked", {}).items():
        info(f"\n--- UNTRACKED: {rel} ({len(content)}B) ---"); print(content)
    chat = data.get("chat_history", [])
    if chat: info(f"\n--- CHAT ({len(chat)} turns) ---"); _print_chat(chat)

def _flock_gitdir(path):
    try:
        p = str(Path(path).resolve())
        r = subprocess.run(["git","rev-parse","--absolute-git-dir"],
                           capture_output=True, text=True, cwd=p)
        if r.returncode != 0: return None
        sd = os.path.join(r.stdout.strip(), "switch-machines")
        os.makedirs(sd, mode=0o700, exist_ok=True)
        fd = os.open(os.path.join(sd, ".proc.lock"), os.O_WRONLY | os.O_CREAT, 0o600)
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError: os.close(fd); die("Another switch-machines process running for this repo")
        return fd
    except SystemExit: raise
    except Exception: return None

def main():
    p = argparse.ArgumentParser(prog="switch-machines",
        description="Transfer Codex chat + uncommitted edits between Macs")
    sub = p.add_subparsers(dest="cmd", required=True)
    ex = sub.add_parser("export")
    ex.add_argument("--path", required=True)
    ex.add_argument("--thread-id", required=True)
    ex.add_argument("--to", required=True, help="Destination hostname")
    ex.add_argument("--reviewed", required=True, action="store_true")
    ex.add_argument("--parent", help="Parent bundle ID (for return)")
    ex.add_argument("--output", "-o", required=True, help="Private output directory")
    ap = sub.add_parser("apply")
    ap.add_argument("bundle", help="Bundle JSON path")
    ap.add_argument("--path", required=True, help="Dest worktree path")
    st = sub.add_parser("status"); st.add_argument("--path")
    ul = sub.add_parser("unlock"); ul.add_argument("--path")
    sh = sub.add_parser("show"); sh.add_argument("file", help="Bundle or receipt JSON")
    rv = sub.add_parser("review"); rv.add_argument("file", help="Bundle JSON for full review")
    cmds = {"export": cmd_export, "apply": cmd_apply, "status": cmd_status,
            "unlock": cmd_unlock, "show": cmd_show, "review": cmd_review}
    args = p.parse_args()
    lock_fd = None
    if args.cmd in ("export", "apply", "unlock"):
        wt_path = args.path or os.getcwd()
        lock_fd = _flock_gitdir(wt_path)
        if lock_fd is None: die("Cannot acquire gitdir lock")
    try: cmds[args.cmd](args)
    finally:
        if lock_fd is not None: os.close(lock_fd)

if __name__ == "__main__":
    main()
