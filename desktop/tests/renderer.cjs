const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { _electron } = require("playwright-core");
const axe = require("axe-core");

async function test() {
  const executablePath = fs.realpathSync(process.argv[2]);
  assert(fs.existsSync(path.join(path.dirname(executablePath), "resources", "app.asar")));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "Orchestrator UI "));
  const project = path.join(profile, "Demo project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "sample.txt"), "hello world");
  const env = {};
  for (const key of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMFILES(X86)"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PATH = ["System32", "System32/WindowsPowerShell/v1.0", "."].map(p => path.join(env.SYSTEMROOT, p)).join(path.delimiter);
  env.ORCHESTRATOR_QA_USER_DATA_DIR = env.USERPROFILE = env.HOME = profile;
  env.ORCHESTRATOR_QA_SESSION_KEY = randomBytes(16).toString("hex");
  for (const name of ["TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"]) {
    env[name] = path.join(profile, name);
    fs.mkdirSync(env[name]);
  }
  let app, page;
  try {
    const gitPath = execFileSync("where.exe", ["git.exe"], {encoding:"utf8", windowsHide:true}).split(/\r?\n/)[0];
    env.PATH += path.delimiter + path.dirname(gitPath);
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = path.join(profile, "empty.gitconfig");
    const git = (...args) => execFileSync(gitPath, args, {env, cwd:project, windowsHide:true, encoding:"utf8"}).trim();
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.name", "Orchestrator QA");
    git("config", "user.email", "qa@example.test");
    git("add", "sample.txt");
    git("commit", "--quiet", "-m", "Initial sample");
    app = await _electron.launch({ executablePath, cwd: profile, env, args: ["--disable-gpu"], timeout: 30000 });
    page = await app.firstWindow();
    page.setDefaultTimeout(6000);
    const errors = [];
    const findings = [];
    page.on("pageerror", error => errors.push(error.message));
    const role = (type, name) => page.getByRole(type, { name, exact: true });
    const button = name => role("button", name);
    const key = k => page.keyboard.press(k);
    async function activate(target) {
      await target.waitFor();
      for (let i = 0; i < 60; i++) {
        if (await target.evaluate(el => el === document.activeElement)) return key("Enter");
        await key("Tab");
      }
      throw new Error("Cannot reach " + await target.textContent() + " with Tab");
    }
    async function scan(view) {
      // Measure the settled foreground colors, including after route transitions.
      await page.waitForTimeout(450);
      await page.evaluate(axe.source);
      const violations = await page.evaluate(async () => {
        const {violations} = await window.axe.run(document, {runOnly: ["wcag2a","wcag2aa","wcag21a","wcag21aa"]});
        return violations.map(v => [v.id, v.nodes.length, v.nodes.slice(0, 3).map(n => [n.html.slice(0, 110), n.failureSummary?.slice(0, 220)])]);
      });
      if (violations.length) findings.push({view, violations});
      console.log("Scanned", view, violations.length, "violations");
    }
    await button("Continue without accounts").waitFor({timeout:30000});
    await scan("accounts");
    await activate(button("Continue without accounts"));
    const folder = role("textbox", "Workspace folder");
    await folder.fill(path.join(project, "missing"));
    await key("Enter");
    await page.getByRole("alert").first().waitFor();
    await folder.fill(project);
    await key("Enter");
    await activate(button("Open Workspace"));
    const message = role("textbox", "Message");
    await message.waitFor();
    await scan("chat");
    await message.fill("unsent draft");
    await key("Control+Shift+1");
    await page.getByRole("button", {name:"Chat", exact:true, pressed:true}).waitFor();
    assert.equal(await message.inputValue(), "unsent draft");
    await key("Control+Shift+2");
    await key("F1");
    await button("Close guide").waitFor();
    await scan("guide");
    await key("Escape");
    await key("Control+k");
    await role("textbox", "Search commands").waitFor();
    await scan("palette");
    await key("Escape");
    await key("Control+,");
    await button("Back").waitFor();
    await scan("providers");
    await page.getByRole("button", {name:/^General /}).click();
    await page.getByText("Setup wizard", {exact:true}).waitFor();
    await scan("settings");
    await key("Escape");
    await key("Control+Shift+p");
    await page.getByRole("button", {name:"Monitor", exact:true, pressed:true}).waitFor();
    await scan("monitor");
    await key("Control+Shift+2");
    await message.fill("/status");
    await key("Enter");
    await page.getByText(/No worker tasks/).first().waitFor();
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.qaCopy = text; } } });
    });
    await button("Copy response").click();
    await page.waitForFunction(() => window.qaCopy?.includes("No worker tasks"));
    // Synthetic media APIs only. Never record audio or change the system clipboard.
    await page.addInitScript(() => {
      window.SpeechRecognition = class {
        start() { this.onerror({error:"not-allowed"}); }
        stop() {}
      };
    });
    await page.reload();
    await page.getByText(/No worker tasks/).first().waitFor();
    await button("Voice dictation").click();
    await page.getByText(/Microphone access denied/).first().waitFor();
    assert.equal(await message.inputValue(), "");
    const python = path.join(path.dirname(executablePath), "resources", "python", "python.exe");
    const doc = path.join(profile, "notes.docx");
    execFileSync(python, ["-I", "-B", "-c", [
      "from zipfile import ZipFile",
      "from sys import argv",
      "with ZipFile(argv[1], 'w') as archive:",
      `    archive.writestr('[Content_Types].xml', '<Types/>')`,
      `    archive.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Sample</w:t></w:r></w:p></w:body></w:document>')`,
    ].join("\n"), doc], {env, cwd:profile, windowsHide:true});
    await page.locator('form input[type="file"]').first().setInputFiles(doc);
    await page.getByText(/Extracted.*6 chars/).first().waitFor();
    await page.getByRole("button", {name:/Remove .*notes.docx/}).click();
    await page.getByText(/Extracted.*6 chars/).waitFor({state:"hidden"});
    await button("Files").click();
    await page.getByText("sample.txt", {exact:true}).first().click();
    const editor = role("textbox", "Edit sample.txt");
    await editor.fill("edited");
    await key("Control+s");
    await page.getByText("Saved sample.txt", {exact:true}).waitFor();
    assert.equal(fs.readFileSync(path.join(project, "sample.txt"), "utf8"), "edited");
    await scan("editor");
    await editor.fill("unsaved draft");
    fs.writeFileSync(path.join(project, "sample.txt"), "external change");
    await key("Control+s");
    await button("Select draft").waitFor();
    assert.equal(await editor.inputValue(), "unsaved draft");
    assert.equal(fs.readFileSync(path.join(project, "sample.txt"), "utf8"), "external change");
    await page.getByText("Saved sample.txt", {exact:true}).waitFor({state:"hidden"});
    page.once("dialog", dialog => dialog.accept());
    await button("Reload file from disk").click();
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="Edit sample.txt"]')?.value === "external change");
    await page.getByRole("button", {name:/^Changes( |$)/}).click();
    await button("Stage sample.txt").click();
    await button("Unstage sample.txt").click();
    await button("Stage sample.txt").click();
    await button("Unstage sample.txt").waitFor();
    await scan("changes");
    await role("textbox", "Commit message").fill("Save external change");
    await key("Control+Enter");
    await page.getByText(/^Committed/).first().waitFor();
    assert.equal(git("log", "-1", "--format=%s"), "Save external change");
    assert.equal(git("show", "HEAD:sample.txt"), "external change");
    await button("Preview").click();
    await scan("preview");
    const address = role("textbox", "Local preview URL");
    await address.fill(page.url());
    await key("Enter");
    await page.getByText(/Enter a local web address/).first().waitFor();
    const server = require("node:http").createServer((req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end("<p>QA local preview</p>");
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      await address.fill("http://127.0.0.1:" + server.address().port);
      await key("Enter");
      await page.frameLocator('iframe[title="Localhost preview"]').getByText("QA local preview").waitFor();
    } finally {
      server.close();
      server.closeAllConnections();
    }
    await button("Toggle light/dark theme").click();
    await scan("other theme");
    await page.emulateMedia({forcedColors:"active"});
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.5));
    await key("Control+/");
    await page.waitForFunction(() => document.activeElement.getAttribute("aria-label") === "Message");
    await scan("forced colors and zoom");
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    await page.emulateMedia({forcedColors:"none"});
    await key("Control+,");
    await page.getByRole("button", {name:/^Sessions /}).click();
    page.once("dialog", dialog => dialog.dismiss());
    await button("Clear").click();
    const deleted = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().includes("/api/sessions"));
    page.once("dialog", dialog => dialog.accept());
    await button("Clear").click();
    assert.equal((await deleted).status(), 204);
    await key("Escape");
    await message.waitFor();
    await key("Control+,");
    await page.getByRole("button", {name:/^Privacy /}).click();
    page.once("dialog", dialog => dialog.accept());
    await button("Clear cache").click();
    await page.getByText(/from cache\/temp/).first().waitFor();
    page.once("dialog", dialog => dialog.accept());
    await button("Reset").click();
    await button("Continue without accounts").waitFor();
    assert.equal(git("show", "HEAD:sample.txt"), "external change");
    console.log("Passed local preview, history deletion, cache clear and setup reset");
    assert.deepEqual(errors, []);
    assert.deepEqual(findings, []);
  } catch (err) {
    if (page && !page.isClosed()) console.error((await page.locator("body").ariaSnapshot()).slice(-1300));
    throw err;
  } finally {
    if (app) await app.close();
    fs.rmSync(profile, {recursive:true, force:true, maxRetries:5, retryDelay:300});
  }
}
test().catch(err => { console.error(err); process.exitCode = 1; });
