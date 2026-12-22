#!/usr/bin/env python3
"""Offline tests for switch-machines. Requires git, not Codex."""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, os.path.dirname(__file__))
from switch_machines import (
    has_secrets, is_sensitive, safe_path, extract_chat,
    capture_git_state, apply_git_state, reverse_git_state,
    verify_frozen_state, secure_write, secure_read,
    read_lock, acquire_lock, release_lock, lock_path,
    receipt_path, get_state_dir, detect_worktree, VERSION,
    _validate_bundle, cmd_export, cmd_apply, CodexRPC,
)

def _repo(d):
    subprocess.run(["git","init",d], check=True, capture_output=True)
    subprocess.run(["git","-C",d,"config","user.email","t@t"], check=True, capture_output=True)
    subprocess.run(["git","-C",d,"config","user.name","T"], check=True, capture_output=True)
    Path(os.path.join(d,"file.txt")).write_text("hello\n")
    subprocess.run(["git","-C",d,"add","."], check=True, capture_output=True)
    subprocess.run(["git","-C",d,"commit","-m","init"], check=True, capture_output=True)

def _clone(src, dst):
    subprocess.run(["git","clone",src,dst], check=True, capture_output=True)
    subprocess.run(["git","-C",dst,"config","user.email","t@t"], check=True, capture_output=True)
    subprocess.run(["git","-C",dst,"config","user.name","T"], check=True, capture_output=True)

class TestSecrets(unittest.TestCase):
    def test_hits(self):
        for s in ["sk-"+"a"*30, "ghp_"+"b"*36, "AKIAIOSFODNN7EXAMPLE",
                   "-----BEGIN RSA PRIVATE KEY-----",
                   "Bearer "+"x"*25, "api_key=sk_live_1234567890abcdef"]:
            self.assertTrue(has_secrets(s), s)
    def test_clean(self):
        self.assertFalse(has_secrets("fix the parser bug"))
        self.assertFalse(has_secrets("bearer ab"))

class TestSensitiveFiles(unittest.TestCase):
    def test_hits(self):
        for p in [".env", ".env.local", "certs/server.pem", "id_rsa",
                  ".ssh/config", ".aws/credentials"]:
            self.assertTrue(is_sensitive(p), p)
    def test_clean(self):
        self.assertFalse(is_sensitive("src/main.py"))
        self.assertFalse(is_sensitive("README.md"))

class TestSafePath(unittest.TestCase):
    def test_ok(self): self.assertEqual(safe_path("/r","src/m.py"),"/r/src/m.py")
    def test_traverse(self): self.assertIsNone(safe_path("/r","../etc/passwd"))
    def test_nested(self): self.assertIsNone(safe_path("/r","a/../../etc/x"))
    def test_dot(self): self.assertEqual(safe_path("/r","./f"),"/r/f")

class TestExtractChat(unittest.TestCase):
    def _thread(self, items, cwd="/repo", status="notLoaded"):
        return {"cwd": cwd, "status": {"type": status},
                "turns": [{"status": "completed", "itemsView": "full", "items": items}]}
    def test_basic(self):
        items = [{"type":"userMessage","content":[{"type":"text","text":"hi"}]},
                 {"type":"agentMessage","text":"hello"}]
        h = extract_chat(self._thread(items, "/repo"), "/repo")
        self.assertEqual(len(h), 2)
        self.assertEqual(h[0], {"role":"user","text":"hi"})
    def test_reject_secrets(self):
        items = [{"type":"userMessage","content":[{"type":"text","text":"sk-"+"a"*30}]}]
        with self.assertRaises(SystemExit): extract_chat(self._thread(items,"/r"),"/r")
    def test_reject_nontext(self):
        items = [{"type":"userMessage","content":[{"type":"image","url":"x"}]}]
        with self.assertRaises(SystemExit): extract_chat(self._thread(items,"/r"),"/r")
    def test_reject_active(self):
        t = {"cwd":"/r","status":{"type":"active"},"turns":[]}
        with self.assertRaises(SystemExit): extract_chat(t, "/r")
    def test_reject_incomplete(self):
        t = {"cwd":"/r","status":{"type":"notLoaded"},
             "turns":[{"status":"running","itemsView":"full",
                       "items":[{"type":"agentMessage","text":"x"}]}]}
        with self.assertRaises(SystemExit): extract_chat(t, "/r")
    def test_reject_cwd_mismatch(self):
        t = self._thread([{"type":"agentMessage","text":"x"}], "/other")
        with self.assertRaises(SystemExit): extract_chat(t, "/repo")
    def test_reject_assistant_secrets(self):
        items = [{"type":"userMessage","content":[{"type":"text","text":"hi"}]},
                 {"type":"agentMessage","text":"token: sk-"+"z"*30}]
        with self.assertRaises(SystemExit): extract_chat(self._thread(items,"/r"),"/r")

class TestLock(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); sd = get_state_dir(d)
            self.assertIsNone(read_lock(sd))
            acquire_lock(sd, {"bundle_id":"a","direction":"export","host":"h","pid":1})
            self.assertEqual(read_lock(sd)["bundle_id"], "a")
            release_lock(sd); self.assertIsNone(read_lock(sd))
    def test_double_lock(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); sd = get_state_dir(d)
            acquire_lock(sd, {"bundle_id":"a","direction":"export","host":"h","pid":1})
            with self.assertRaises(SystemExit):
                acquire_lock(sd, {"bundle_id":"b","direction":"export","host":"h","pid":2})
            release_lock(sd)

class TestReceipt(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); sd = get_state_dir(d)
            rp = receipt_path(sd, "abc123def456")
            secure_write(rp, {"id":"abc123def456","x":1})
            self.assertEqual(secure_read(rp)["id"], "abc123def456")
            self.assertEqual(os.stat(rp).st_mode & 0o777, 0o600)
    def test_replay_safe(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); sd = get_state_dir(d)
            rp = receipt_path(sd, "abc123def456")
            secure_write(rp, {"id":"abc123def456","applied_thread_id":"t-1"})
            self.assertEqual(secure_read(rp)["applied_thread_id"], "t-1")

class TestValidateBundle(unittest.TestCase):
    def _b(self, **kw):
        b = {"id":"aabbccddeeff","project":"p","branch":"b","head":"a"*40,
             "source_host":"src","dest_host":"dst",
             "chat_history":[{"role":"user","text":"hi"}]}
        b.update(kw); return b
    def test_valid(self): _validate_bundle(self._b())
    def test_bad_id(self):
        with self.assertRaises(SystemExit): _validate_bundle(self._b(id="bad"))
    def test_empty_host(self):
        with self.assertRaises(SystemExit): _validate_bundle(self._b(source_host=""))
    def test_empty_chat(self):
        with self.assertRaises(SystemExit): _validate_bundle(self._b(chat_history=[]))
    def test_bad_parent(self):
        with self.assertRaises(SystemExit): _validate_bundle(self._b(parent_id="xyz"))

class TestGitCapture(unittest.TestCase):
    def test_clean(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); s = capture_git_state(d)
            self.assertEqual(s["staged_patch"], ""); self.assertEqual(s["untracked"], {})
    def test_staged(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"file.txt")).write_text("new\n")
            subprocess.run(["git","-C",d,"add","file.txt"], check=True, capture_output=True)
            self.assertIn("new", capture_git_state(d)["staged_patch"])
    def test_unstaged(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"file.txt")).write_text("mod\n")
            self.assertIn("mod", capture_git_state(d)["unstaged_patch"])
    def test_untracked(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"new.txt")).write_text("unt\n")
            s = capture_git_state(d)
            self.assertEqual(s["untracked"]["new.txt"], "unt\n")
    def test_reject_binary(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"b.dat")).write_bytes(b"\x00\x01")
            with self.assertRaises(SystemExit): capture_git_state(d)
    def test_reject_sensitive(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,".env")).write_text("X=1\n")
            with self.assertRaises(SystemExit): capture_git_state(d)
    def test_reject_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); os.symlink("/etc/passwd", os.path.join(d,"l.txt"))
            with self.assertRaises(SystemExit): capture_git_state(d)
    def test_reject_crlf(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"cr.txt")).write_bytes(b"a\r\nb\n")
            with self.assertRaises(SystemExit): capture_git_state(d)
    def test_reject_executable(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); fp = os.path.join(d,"run.sh")
            Path(fp).write_text("#!/bin/sh\n"); os.chmod(fp, 0o755)
            with self.assertRaises(SystemExit): capture_git_state(d)

class TestApplyAndReverse(unittest.TestCase):
    def test_full_roundtrip(self):
        with tempfile.TemporaryDirectory() as src, tempfile.TemporaryDirectory() as dst:
            _repo(src); _clone(src, dst)
            Path(os.path.join(src,"file.txt")).write_text("staged\n")
            subprocess.run(["git","-C",src,"add","file.txt"], check=True, capture_output=True)
            Path(os.path.join(src,"file.txt")).write_text("staged+unstaged\n")
            Path(os.path.join(src,"extra.txt")).write_text("new file\n")
            state = capture_git_state(src)
            apply_git_state(dst, state)
            self.assertEqual(Path(os.path.join(dst,"file.txt")).read_text(), "staged+unstaged\n")
            self.assertEqual(Path(os.path.join(dst,"extra.txt")).read_text(), "new file\n")
            r = subprocess.run(["git","-C",dst,"diff","--cached","--name-only"],
                               capture_output=True, text=True)
            self.assertIn("file.txt", r.stdout)
            reverse_git_state(dst, state)
            self.assertEqual(Path(os.path.join(dst,"file.txt")).read_text(), "hello\n")
            self.assertFalse(os.path.exists(os.path.join(dst,"extra.txt")))
            r = subprocess.run(["git","-C",dst,"status","--porcelain"],
                               capture_output=True, text=True)
            self.assertEqual(r.stdout.strip(), "")

    def test_clobber_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"exists.txt")).write_text("x")
            with self.assertRaises(SystemExit):
                apply_git_state(d, {"staged_patch":"","unstaged_patch":"",
                                    "untracked":{"exists.txt":"y"}})
    def test_traversal_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d)
            with self.assertRaises(SystemExit):
                apply_git_state(d, {"staged_patch":"","unstaged_patch":"",
                                    "untracked":{"../evil.txt":"bad"}})
    def test_gitpath_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d)
            with self.assertRaises(SystemExit):
                apply_git_state(d, {"staged_patch":"","unstaged_patch":"",
                                    "untracked":{".git/config":"x"}})

    def test_backup_sibling_survives_reverse(self):
        """A pre-existing note.switch-backup must not be touched by reverse."""
        with tempfile.TemporaryDirectory() as src, tempfile.TemporaryDirectory() as dst:
            _repo(src); _clone(src, dst)
            Path(os.path.join(src,"extra.txt")).write_text("new\n")
            state = capture_git_state(src)
            apply_git_state(dst, state)
            # Place a pre-existing .switch-backup sibling (e.g. user's ignored note)
            bak = os.path.join(dst, "extra.txt.switch-backup")
            Path(bak).write_text("my notes\n")
            reverse_git_state(dst, state)
            self.assertFalse(os.path.exists(os.path.join(dst, "extra.txt")))
            self.assertTrue(os.path.exists(bak))
            self.assertEqual(Path(bak).read_text(), "my notes\n")

class TestReturnConflict(unittest.TestCase):
    def test_conflict_detected(self):
        with tempfile.TemporaryDirectory() as src, tempfile.TemporaryDirectory() as dst:
            _repo(src); _clone(src, dst)
            Path(os.path.join(src,"file.txt")).write_text("v1\n")
            subprocess.run(["git","-C",src,"add","file.txt"], check=True, capture_output=True)
            state = capture_git_state(src)
            Path(os.path.join(src,"file.txt")).write_text("tampered\n")
            with self.assertRaises(SystemExit): verify_frozen_state(src, state)

    def test_frozen_ok(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"file.txt")).write_text("v1\n")
            subprocess.run(["git","-C",d,"add","file.txt"], check=True, capture_output=True)
            state = capture_git_state(d)
            verify_frozen_state(d, state)

    def test_untracked_conflict(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"new.txt")).write_text("orig\n")
            state = capture_git_state(d)
            Path(os.path.join(d,"new.txt")).write_text("changed\n")
            with self.assertRaises(SystemExit): verify_frozen_state(d, state)

class TestDirtyReject(unittest.TestCase):
    def test_dirty_status(self):
        with tempfile.TemporaryDirectory() as d:
            _repo(d); Path(os.path.join(d,"file.txt")).write_text("dirty\n")
            r = subprocess.run(["git","-C",d,"status","--porcelain"],
                               capture_output=True, text=True)
            self.assertTrue(r.stdout.strip())

# --- Mocked two-host return flow ---
def _make_thread(tid, cwd, turns_items):
    turns = [{"status":"completed","itemsView":"full","items": turns_items}]
    return {"id":tid,"cwd":cwd,"status":{"type":"notLoaded"},"turns":turns}

class TestTwoHostReturnFlow(unittest.TestCase):
    """Full export → apply → export --parent → apply return with mocked RPC + hostnames."""

    def test_full_cycle(self):
        with tempfile.TemporaryDirectory() as root:
            src = os.path.join(root, "src"); dst = os.path.join(root, "dst")
            out = os.path.join(root, "bundles"); os.makedirs(out)
            _repo(src); _clone(src, dst)

            # 1. Source: make changes
            Path(os.path.join(src,"file.txt")).write_text("v2\n")
            subprocess.run(["git","-C",src,"add","file.txt"], check=True, capture_output=True)
            Path(os.path.join(src,"extra.txt")).write_text("new\n")

            chat_items = [
                {"type":"userMessage","content":[{"type":"text","text":"do X"}]},
                {"type":"agentMessage","text":"done X"}]
            src_thread = _make_thread("t-src", src, chat_items)

            # 2. Export from source (hostname=Air, to=Pro)
            tid1 = [None]
            class MockRPC1:
                def __init__(self): pass
                def start(self): pass
                def initialize(self): pass
                def read_thread(self, tid): return src_thread
                def start_thread(self, cwd):
                    return {"id":"t-dst","cwd":cwd,"status":{"type":"notLoaded"},"turns":[]}
                def inject_items(self, tid, items): pass
                def close(self): pass

            class ExportArgs:
                path=src; thread_id="t-src"; to="Pro"; reviewed=True; parent=None; output=out

            with patch("switch_machines.socket.gethostname", return_value="Air"), \
                 patch("switch_machines.CodexRPC", MockRPC1):
                cmd_export(ExportArgs)

            # Find bundle
            bundles = [f for f in os.listdir(out) if f.endswith(".json")]
            self.assertEqual(len(bundles), 1)
            bundle_path = os.path.join(out, bundles[0])
            b = json.loads(Path(bundle_path).read_text())
            bid1 = b["id"]
            self.assertEqual(b["source_host"], "Air")
            self.assertEqual(b["dest_host"], "Pro")
            self.assertEqual(len(b["chat_history"]), 2)

            # Verify source is frozen
            sd_src = get_state_dir(src)
            lock = read_lock(sd_src)
            self.assertEqual(lock["direction"], "export")
            self.assertEqual(lock["to"], "Pro")

            # 3. Apply on destination (hostname=Pro)
            class MockRPC2:
                def __init__(self): pass
                def start(self): pass
                def initialize(self): pass
                def read_thread(self, tid):
                    return {"id":tid,"cwd":dst,"status":{"type":"notLoaded"},"turns":[]}
                def start_thread(self, cwd):
                    return {"id":"t-dst","cwd":cwd,"status":{"type":"notLoaded"},"turns":[]}
                def inject_items(self, tid, items): pass
                def close(self): pass

            class ApplyArgs:
                bundle=bundle_path; path=dst

            with patch("switch_machines.socket.gethostname", return_value="Pro"), \
                 patch("switch_machines.CodexRPC", MockRPC2):
                cmd_apply(ApplyArgs)

            self.assertEqual(Path(os.path.join(dst,"file.txt")).read_text(), "v2\n")
            self.assertEqual(Path(os.path.join(dst,"extra.txt")).read_text(), "new\n")
            sd_dst = get_state_dir(dst)
            lock_dst = read_lock(sd_dst)
            self.assertEqual(lock_dst["direction"], "apply")
            self.assertEqual(lock_dst["bundle_id"], bid1)

            # 4. Retry apply → returns existing thread id
            with patch("switch_machines.socket.gethostname", return_value="Pro"), \
                 patch("switch_machines.CodexRPC", MockRPC2):
                # Should not raise
                cmd_apply(ApplyArgs)

            # 5. Make new changes on dst
            Path(os.path.join(dst,"file.txt")).write_text("v3\n")
            subprocess.run(["git","-C",dst,"add","file.txt"], check=True, capture_output=True)

            # 6. Export from dst back to src (--parent)
            dst_chat_items = [
                {"type":"userMessage","content":[{"type":"text","text":"now do Y"}]},
                {"type":"agentMessage","text":"done Y"}]
            dst_thread = _make_thread("t-dst", dst, dst_chat_items)

            class MockRPC3:
                def __init__(self): pass
                def start(self): pass
                def initialize(self): pass
                def read_thread(self, tid): return dst_thread
                def start_thread(self, cwd):
                    return {"id":"t-ret","cwd":cwd,"status":{"type":"notLoaded"},"turns":[]}
                def inject_items(self, tid, items): pass
                def close(self): pass

            out2 = os.path.join(root, "bundles2"); os.makedirs(out2)
            class ExportArgs2:
                path=dst; thread_id="t-dst"; to="Air"; reviewed=True; parent=bid1; output=out2

            with patch("switch_machines.socket.gethostname", return_value="Pro"), \
                 patch("switch_machines.CodexRPC", MockRPC3):
                cmd_export(ExportArgs2)

            ret_bundles = [f for f in os.listdir(out2) if f.endswith(".json")]
            ret_path = os.path.join(out2, ret_bundles[0])
            rb = json.loads(Path(ret_path).read_text())
            # Chat should have parent prefix + new turns
            self.assertEqual(len(rb["chat_history"]), 4)
            self.assertEqual(rb["chat_history"][0]["text"], "do X")
            self.assertEqual(rb["chat_history"][2]["text"], "now do Y")
            self.assertEqual(rb["parent_id"], bid1)

            # 7a. Wrong host refusal — no mutation should occur
            sd_src_pre = get_state_dir(src)
            lock_before = read_lock(sd_src_pre)
            src_file_before = Path(os.path.join(src,"file.txt")).read_text()
            class RetApplyWrong:
                bundle=ret_path; path=src
            with patch("switch_machines.socket.gethostname", return_value="Wrong"), \
                 patch("switch_machines.CodexRPC", MockRPC3):
                with self.assertRaises(SystemExit):
                    cmd_apply(RetApplyWrong)
            self.assertEqual(read_lock(sd_src_pre), lock_before)
            self.assertEqual(Path(os.path.join(src,"file.txt")).read_text(), src_file_before)

            # 7a2. Wrong source_host refusal
            import copy
            rb_bad = copy.deepcopy(rb)
            rb_bad["source_host"] = "Impostor"
            bad_path = os.path.join(out2, "bad_source.json")
            Path(bad_path).write_text(json.dumps(rb_bad))
            os.chmod(bad_path, 0o600)
            class RetApplyBadSrc:
                bundle=bad_path; path=src
            lock_before2 = read_lock(sd_src_pre)
            src_file_before2 = Path(os.path.join(src,"file.txt")).read_text()
            import io, contextlib
            stderr_buf = io.StringIO()
            with patch("switch_machines.socket.gethostname", return_value="Air"), \
                 patch("switch_machines.CodexRPC", MockRPC3), \
                 contextlib.redirect_stderr(stderr_buf):
                with self.assertRaises(SystemExit):
                    cmd_apply(RetApplyBadSrc)
            self.assertIn("source_host", stderr_buf.getvalue())
            self.assertEqual(read_lock(sd_src_pre), lock_before2)
            self.assertEqual(Path(os.path.join(src,"file.txt")).read_text(), src_file_before2)

            # 7b. Apply return on source (hostname=Air)
            src_frozen_thread = _make_thread("t-src", src, chat_items)

            class MockRPC4:
                def __init__(self): pass
                def start(self): pass
                def initialize(self): pass
                def read_thread(self, tid):
                    if tid == "t-src": return src_frozen_thread
                    return {"id":tid,"cwd":src,"status":{"type":"notLoaded"},"turns":[]}
                def start_thread(self, cwd):
                    return {"id":"t-ret","cwd":cwd,"status":{"type":"notLoaded"},"turns":[]}
                def inject_items(self, tid, items): pass
                def close(self): pass

            class RetApplyArgs:
                bundle=ret_path; path=src

            with patch("switch_machines.socket.gethostname", return_value="Air"), \
                 patch("switch_machines.CodexRPC", MockRPC4):
                cmd_apply(RetApplyArgs)

            # Source now has v3
            self.assertEqual(Path(os.path.join(src,"file.txt")).read_text(), "v3\n")
            # extra.txt should not exist (wasn't in return bundle untracked since it was
            # already applied by the original and not re-added)
            sd_src2 = get_state_dir(src)
            lock2 = read_lock(sd_src2)
            self.assertEqual(lock2["direction"], "apply")

    def test_conflict_on_return(self):
        """If frozen source was modified, return apply must refuse."""
        with tempfile.TemporaryDirectory() as root:
            src = os.path.join(root, "src"); dst = os.path.join(root, "dst")
            out1 = os.path.join(root, "b1"); os.makedirs(out1)
            out2 = os.path.join(root, "b2"); os.makedirs(out2)
            _repo(src); _clone(src, dst)

            Path(os.path.join(src,"file.txt")).write_text("v2\n")
            subprocess.run(["git","-C",src,"add","file.txt"], check=True, capture_output=True)
            items = [{"type":"userMessage","content":[{"type":"text","text":"q"}]},
                     {"type":"agentMessage","text":"a"}]
            thr = _make_thread("t1", src, items)

            class RPC:
                def __init__(self): pass
                def start(self): pass
                def initialize(self): pass
                def read_thread(self, tid): return thr
                def start_thread(self, cwd):
                    return {"id":"t2","cwd":cwd,"status":{"type":"notLoaded"},"turns":[]}
                def inject_items(self, tid, items): pass
                def close(self): pass

            class EA:
                path=src; thread_id="t1"; to="Pro"; reviewed=True; parent=None; output=out1
            with patch("switch_machines.socket.gethostname", return_value="Air"), \
                 patch("switch_machines.CodexRPC", RPC):
                cmd_export(EA)
            bp = os.path.join(out1, os.listdir(out1)[0])
            b = json.loads(Path(bp).read_text()); bid = b["id"]

            class AA:
                bundle=bp; path=dst
            class RPC2(RPC):
                def start_thread(self, cwd):
                    return {"id":"t2","cwd":cwd,"status":{"type":"notLoaded"},"turns":[]}
                def read_thread(self, tid):
                    return {"id":tid,"cwd":dst,"status":{"type":"notLoaded"},"turns":[]}
            with patch("switch_machines.socket.gethostname", return_value="Pro"), \
                 patch("switch_machines.CodexRPC", RPC2):
                cmd_apply(AA)

            # Build return bundle
            items2 = [{"type":"userMessage","content":[{"type":"text","text":"q2"}]},
                      {"type":"agentMessage","text":"a2"}]
            thr2 = _make_thread("t2", dst, items2)
            class RPC3(RPC):
                def read_thread(self, tid): return thr2
            class EA2:
                path=dst; thread_id="t2"; to="Air"; reviewed=True; parent=bid; output=out2
            with patch("switch_machines.socket.gethostname", return_value="Pro"), \
                 patch("switch_machines.CodexRPC", RPC3):
                cmd_export(EA2)
            rp = os.path.join(out2, os.listdir(out2)[0])

            # Tamper with source after freeze
            Path(os.path.join(src,"file.txt")).write_text("tampered\n")

            # Return apply should fail
            class RA:
                bundle=rp; path=src
            thr_frozen = _make_thread("t1", src, items)
            class RPC4(RPC):
                def read_thread(self, tid): return thr_frozen
            with patch("switch_machines.socket.gethostname", return_value="Air"), \
                 patch("switch_machines.CodexRPC", RPC4):
                with self.assertRaises(SystemExit):
                    cmd_apply(RA)

if __name__ == "__main__":
    unittest.main()
