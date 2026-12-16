import test from "node:test";
import assert from "node:assert/strict";

import {
  login,
  logout,
  normalizeApiBaseUrl,
  parseJsonResponse,
  normalizeRequestErrorMessage,
  rejectPasswordChangeRequest,
  rejectPasswordResetRequest,
  rejectProfileChange,
} from "./auth";
import {
  getWebToken,
  readLoginPrefill,
  saveLoginPrefill,
} from "../session-store";

test("normalizeApiBaseUrl adds a protocol for localhost-style values", () => {
  assert.equal(
    normalizeApiBaseUrl("localhost:4000/api"),
    "http://localhost:4000/api",
  );
});

// 两句话都会原样出现在登录页的报错框里：看的人是采购人员，不是运维——
// 不能让人去「确认后端已启动」或「检查环境变量」（2026-11-30 文案裁定）
test("normalizeRequestErrorMessage：连不上服务时只说重试或找管理员，不提后端", () => {
  const expected = "无法连接到系统服务，请稍后重试或联系管理员";
  for (const raw of [
    "Failed to fetch",
    "Load failed",
    "NetworkError when attempting to fetch resource.",
  ]) {
    assert.equal(normalizeRequestErrorMessage(new Error(raw)), expected, raw);
  }
  // 没有任何说明的失败同样归到这一句
  assert.equal(normalizeRequestErrorMessage(new Error("   ")), expected);
  assert.equal(normalizeRequestErrorMessage("boom"), expected);
  assert.equal(normalizeRequestErrorMessage(undefined), expected);
});

test("normalizeRequestErrorMessage：服务地址配错时只让找管理员，不让人查环境变量", () => {
  const expected = "系统服务地址配置有误，请联系管理员";
  assert.equal(
    normalizeRequestErrorMessage(
      new Error("The string did not match the expected pattern."),
    ),
    expected,
  );
  assert.equal(normalizeRequestErrorMessage(new Error("Invalid URL")), expected);
  assert.equal(
    normalizeRequestErrorMessage(new Error("Failed to parse URL from x")),
    expected,
  );
});

test("normalizeRequestErrorMessage：其余报错原文照转，不改动", () => {
  assert.equal(
    normalizeRequestErrorMessage(new Error("用户名或密码错误")),
    "用户名或密码错误",
  );
});

test("parseJsonResponse converts plain-text 500 responses into a friendly message", async () => {
  await assert.rejects(
    () =>
      parseJsonResponse(
        new Response("Internal Server Error", {
          status: 500,
          headers: { "content-type": "text/plain" },
        }),
      ),
    new Error("服务处理失败，请稍后重试。"),
  );
});

// ── 请求体的键名（2026-12-15 终审补）──
// 接口的全局校验管道开着 whitelist：请求体里键名写错的字段会被悄悄剥掉——不报错、不落库。
// 拒绝资料变更的理由此前放在 note 键里（接口收的是 decisionNote），从来到不了后端：
// 审批人白填、申请人不知道为什么被拒、审计里原因是空。这里让真的请求函数发请求，抓请求体逐个核键名。

/** 让这一段里的请求都拿到同一个回包，并把每个请求的方法、路径与请求体记下来 */
async function captureRequests(run: () => Promise<void>) {
  const saved = globalThis.fetch;
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({
      method: init?.method ?? "GET",
      path: url.slice(url.indexOf("/api") + 4),
      body: JSON.parse(String(init?.body ?? "null")) as unknown,
    });
    return new Response(JSON.stringify({ id: "req-1", status: "REJECTED" }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = saved;
  }
  return sent;
}

test("拒绝类的请求体用接口认的键名 decisionNote：三个拒绝函数填的理由都带得出去", async () => {
  const sent = await captureRequests(async () => {
    await rejectPasswordChangeRequest("req-1", "理由甲");
    await rejectPasswordResetRequest("req-1", "理由乙");
    await rejectProfileChange("req-1", "理由丙");
  });
  assert.deepEqual(
    sent.map((s) => `${s.method} ${s.path} ${JSON.stringify(s.body)}`),
    [
      'POST /auth/admin/password-change-requests/req-1/reject {"decisionNote":"理由甲"}',
      'POST /auth/admin/password-reset-requests/req-1/reject {"decisionNote":"理由乙"}',
      'POST /auth/admin/profile-change-requests/req-1/reject {"decisionNote":"理由丙"}',
    ],
  );
});

// ── 「记住密码」门控（勾选才落本地预填，登出不再清除）──

class LocalStorageMock {
  private store = new Map<string, string>();

  getItem(key: string) {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.store.set(key, value);
  }

  removeItem(key: string) {
    this.store.delete(key);
  }

  clear() {
    this.store.clear();
  }
}

class SessionStorageMock {
  private store = new Map<string, string>();

  getItem(key: string) {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.store.set(key, value);
  }

  removeItem(key: string) {
    this.store.delete(key);
  }

  clear() {
    this.store.clear();
  }
}

function installWindowMock() {
  const localStorage = new LocalStorageMock();
  const sessionStorage = new SessionStorageMock();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage, sessionStorage },
  });
  return { localStorage, sessionStorage };
}

function stubFetchOk(body: unknown) {
  globalThis.fetch = (async (
    _input: RequestInfo | URL,
    _init?: RequestInit,
  ) => {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

test("记住密码勾选：登录成功后保存账号密码预填，请求体不夹带 remember", async () => {
  installWindowMock();
  let sentBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    return new Response(
      JSON.stringify({ success: true, access_token: "tok-1", role: "staff", username: "Swhi-CGZX-05" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  await login({ username: "Swhi-CGZX-05", password: "secret", remember: true });

  assert.deepEqual(readLoginPrefill(), { username: "Swhi-CGZX-05", password: "secret" });
  assert.deepEqual(Object.keys(sentBody ?? {}).sort(), ["password", "username"]);
  assert.equal(getWebToken(), "tok-1");
});

test("记住密码未勾选：登录不保存预填，并清除此前记住的旧预填", async () => {
  installWindowMock();
  stubFetchOk({ success: true, access_token: "tok-2", role: "staff", username: "Swhi-CGZX-05" });

  saveLoginPrefill("old-user", "old-pass");
  assert.ok(readLoginPrefill(), "前置：旧预填存在");

  await login({ username: "Swhi-CGZX-05", password: "secret", remember: false });

  assert.equal(readLoginPrefill(), null, "取消勾选后的登录应撤销旧预填");
});

test("手动登出：保留记住的密码预填，仅清除当前标签页的登录令牌", async () => {
  installWindowMock();
  stubFetchOk({ success: true, access_token: "tok-3", role: "staff", username: "u1" });

  await login({ username: "u1", password: "p1", remember: true });
  assert.ok(readLoginPrefill());

  stubFetchOk({ success: true });
  await logout();

  assert.deepEqual(readLoginPrefill(), { username: "u1", password: "p1" }, "登出不应清除勾选记住的预填");
  assert.equal(getWebToken(), null);
});
