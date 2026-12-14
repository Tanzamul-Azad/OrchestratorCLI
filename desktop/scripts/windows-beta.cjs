// Reproducible staging only. Publishing is a separate, explicit step.
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {createHash} = require("node:crypto");

const root = path.resolve(__dirname, "../..");
const version = require("../package.json").version;
if (!/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) throw new Error("Expected a beta version.");
const signed = process.argv.includes("--signed");
const channel = signed ? version + "-signed" : version;
const stage = path.join(root, "release", channel);
const output = path.join(root, "temp", "windows-" + channel);
const site = path.join(stage,"site");
const file = "AI-Orchestrator-Setup-" + version + ".exe";
const npm = (folder, ...args) => execFileSync(process.execPath,[process.env.npm_execpath, ...args],{
  cwd:path.join(root,folder),stdio:"inherit",windowsHide:true,
  env:{...process.env,CSC_IDENTITY_AUTO_DISCOVERY:"false"},
});
if(process.platform!=="win32" || process.arch!=="x64") throw new Error("Build the beta on Windows x64.");
if (process.env.ORCHESTRATOR_PUBLIC_RELEASE) throw new Error("Unsigned beta build only. Use the signed pipeline for stable releases.");
function checkSigner(...files) {
  const env = {...process.env};
  delete env.PSModulePath;
  execFileSync("pwsh.exe",
    ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname,"signing-check.ps1"), ...files],
    {env, stdio:"inherit", windowsHide:true});
}
if (signed) checkSigner();
const signingOptions = signed ? [
  "--config.forceCodeSigning=true",
  "--config.win.signtoolOptions.certificateSha1=" + process.env.ORCHESTRATOR_CERT_THUMBPRINT,
  "--config.win.signExecutable=true",
] : ["--config.win.signExecutable=false"];
if (!process.argv.includes("--stage-only")) {
  npm("desktop","run","dist:win","--",...signingOptions,
    "--config.directories.output="+output, "--config.extraMetadata.version="+version,
    "--config.appId=dev.ahbab.orchestrator.beta", "--config.productName=AI Orchestrator Beta",
    "--config.nsis.shortcutName=AI Orchestrator Beta","--config.nsis.uninstallDisplayName=AI Orchestrator Beta");
}
const installer = path.join(output,file);
if (signed) checkSigner(installer,path.join(output,"win-unpacked","AI Orchestrator Beta.exe"));
function hash(name,algorithm="sha256",encoding="hex") {
  return createHash(algorithm).update(fs.readFileSync(name)).digest(encoding);
}
const manifest=fs.readdirSync(output).filter(f=>f.endsWith(".yml"))
  .map(f=>fs.readFileSync(path.join(output,f),"utf8")).join("\n");
if(!manifest.includes(file) || !manifest.includes(hash(installer,"sha512","base64"))) {
  throw new Error("Installer does not match its update manifest.");
}
const digest = hash(installer);
process.env.BETA_SHA256 = digest;
process.env.BETA_BYTES = String(fs.statSync(installer).size);
npm("downloader_page","run","build","--","--mode","windows-beta","--outDir",site);
const downloads=path.join(site,"downloads");
fs.mkdirSync(downloads,{recursive:true});
const target=path.join(downloads,file);
fs.copyFileSync(installer,target);
if(hash(target)!==digest) throw new Error("Copy verification failed.");
fs.writeFileSync(path.join(downloads,"SHA256SUMS.txt"),digest+"  "+file+"\n");
fs.copyFileSync(path.join(root,"docs","WINDOWS_BETA.md"),path.join(downloads,"README.txt"));
console.log("Verified Windows beta",target,digest);
