import json
import os
import subprocess
import sys
import tempfile
import unittest

BIN = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bin", "your-turn")


class YourTurnTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.file = os.path.join(self.home.name, ".claude", "your-turn", "sid-1.json")

    def run_bin(self, *args, session="sid-1"):
        env = {k: v for k, v in os.environ.items() if k != "CLAUDE_CODE_SESSION_ID"}
        env["HOME"] = self.home.name
        if session is not None:
            env["CLAUDE_CODE_SESSION_ID"] = session
        return subprocess.run([sys.executable, BIN, *args], env=env, capture_output=True, text=True)

    def test_set_writes_file(self):
        r = self.run_bin("결정", "방식 1/2/3 중 고르기")
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(self.file, encoding="utf-8") as f:
            data = json.load(f)
        self.assertEqual(data["kind"], "결정")
        self.assertEqual(data["text"], "방식 1/2/3 중 고르기")
        self.assertIsInstance(data["since"], int)
        # 임시 파일이 남지 않는다
        self.assertEqual(os.listdir(os.path.dirname(self.file)), ["sid-1.json"])
        self.assertIn("방식 1/2/3", self.run_bin().stdout)

    def test_clear_removes_file(self):
        self.run_bin("기다림", "작업 중")
        r = self.run_bin("clear")
        self.assertEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(self.file))
        # 없어도 성공, 조회는 "없음"
        self.assertEqual(self.run_bin("clear").returncode, 0)
        self.assertEqual(self.run_bin().stdout.strip(), "없음")

    def test_bad_kind_or_empty_text(self):
        self.assertEqual(self.run_bin("decide", "x").returncode, 2)
        self.assertEqual(self.run_bin("확인", "  ").returncode, 2)
        self.assertEqual(self.run_bin("확인").returncode, 2)
        self.assertFalse(os.path.exists(self.file))

    def test_no_session_id(self):
        self.assertEqual(self.run_bin("확인", "x", session=None).returncode, 2)

    def test_session_override_and_traversal(self):
        r = self.run_bin("--session", "sid-2", "확인", "x", session=None)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(os.path.exists(os.path.join(self.home.name, ".claude", "your-turn", "sid-2.json")))
        self.assertEqual(self.run_bin("--session", "../x", "확인", "x").returncode, 2)
        self.assertEqual(self.run_bin("확인", "x", session="a/b").returncode, 2)
        self.assertFalse(os.path.exists(os.path.join(self.home.name, ".claude", "x.json")))
        # 허용 목록 밖은 거부
        self.assertEqual(self.run_bin("--session", ".", "확인", "x").returncode, 2)
        self.assertEqual(self.run_bin("--session", "a" * 300, "확인", "x").returncode, 2)

    def test_session_flag_only_at_front(self):
        # 맨 앞이 아니면 --session 은 그냥 설명
        r = self.run_bin("결정", "--session")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.read()["text"], "--session")

    def read(self):
        with open(self.file, encoding="utf-8") as f:
            return json.load(f)

    def write(self, data):
        os.makedirs(os.path.dirname(self.file), exist_ok=True)
        with open(self.file, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)

    def test_same_kind_keeps_since(self):
        self.write({"kind": "결정", "text": "예전", "since": 1000})
        self.assertEqual(self.run_bin("결정", "새 설명").returncode, 0)
        self.assertEqual(self.read(), {"kind": "결정", "text": "새 설명", "since": 1000})

    def test_other_kind_or_broken_resets_since(self):
        self.write({"kind": "기다림", "text": "예전", "since": 1000})
        self.assertEqual(self.run_bin("결정", "새 설명").returncode, 0)
        self.assertGreater(self.read()["since"], 1000)
        with open(self.file, "w", encoding="utf-8") as f:
            f.write("[1, 2")
        self.assertEqual(self.run_bin("결정", "다시").returncode, 0)
        self.assertGreater(self.read()["since"], 1000)
        # 아주 큰 정수 since (OverflowError) 도 지금 시각으로 다시 쓴다
        self.write({"kind": "결정", "text": "큰 수", "since": 10**400})
        self.assertEqual(self.run_bin("결정", "새").returncode, 0)
        self.assertLess(self.read()["since"], 10**15)


if __name__ == "__main__":
    unittest.main()
