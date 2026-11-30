import { constants } from "node:fs";
import { open, realpath, lstat } from "node:fs/promises";
import { resolve, relative, isAbsolute, basename } from "node:path";

const protectedSegment = (segment) =>
  /^\.(git|cingcing|ssh|aws|gnupg|azure|kube)$/i.test(segment) ||
  /^\.env/i.test(segment) ||
  /^(?:\.npmrc|\.pypirc|\.netrc|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(
    segment,
  ) ||
  /(?:secret|credential|private[-_ ]?key|password|api[-_]?key)/i.test(
    segment,
  ) ||
  /^(?:(?:access|refresh|auth)[-_]?)?token(?:\.[^.]+)?$/i.test(segment) ||
  /\.(?:pem|key|p12|pfx|keystore)$/i.test(segment);
const protectedPath = (path) => path.split(/[\\/]+/).some(protectedSegment);
const inside = (root, path) => {
  const part = relative(root, path);
  return part === "" || (!/^\.\.(?:[\\/]|$)/.test(part) && !isAbsolute(part));
};
const error = (text) => new Error(`附件读取失败：${text}`);
function imageType(data) {
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
  )
    return "image/png";
  if (
    data.length >= 3 &&
    data[0] === 0xff &&
    data[1] === 0xd8 &&
    data[2] === 0xff
  )
    return "image/jpeg";
  if (
    data.length >= 6 &&
    ["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"))
  )
    return "image/gif";
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  throw error("图片必须为 PNG、JPEG、GIF 或 WebP。");
}

/** Read a bounded project-owned attachment; callers must validate configured targets. */
export async function readAttachment(project, path, kind) {
  if (
    !["image", "file"].includes(kind) ||
    typeof path !== "string" ||
    !path.trim() ||
    /[\x00-\x1f\x7f]/.test(path)
  )
    throw error("附件类型或路径无效。");
  if (protectedPath(path)) throw error("不允许发送受保护的凭证或内部文件。");
  if (!project || !isAbsolute(project.workspacePath ?? ""))
    throw error("项目目录无效。");
  const rootPaths = [
    project.workspacePath,
    ...(Array.isArray(project.targets)
      ? project.targets.map((t) => t.workspacePath)
      : []),
  ].filter((p) => typeof p === "string" && isAbsolute(p));
  const paths = [],
    roots = [];
  for (const p of [...new Set(rootPaths)]) {
    try {
      const canonical = await realpath(p);
      if (!(await lstat(canonical)).isDirectory())
        throw error("项目目录不可用。");
      paths.push(p);
      roots.push(canonical);
    } catch {
      if (p === project.workspacePath) throw error("项目目录不可用。");
      // A removed child worktree does not prevent sending from the core root.
    }
  }
  const requested = resolve(project.workspacePath, path);
  let canonical;
  try {
    canonical = await realpath(requested);
  } catch {
    throw error("文件不存在或不可访问。");
  }
  if (!roots.some((root) => inside(root, canonical)))
    throw error("文件不属于本项目。");
  if (protectedPath(canonical))
    throw error("不允许发送受保护的凭证或内部文件。");
  if (kind === "image" && /\.svgz?$/i.test(requested))
    throw error("不支持 SVG 图片。");
  const limit = kind === "image" ? 10_000_000 : 20 * 1024 * 1024;
  let file;
  try {
    file = await open(
      canonical,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n)
      throw error("只允许普通文件，且文件不能有硬链接。");
    if (before.size > BigInt(limit)) throw error("文件大小超过限制。");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = await file.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    const after = await file.stat({ bigint: true });
    const named = await lstat(canonical, { bigint: true });
    const currentRoots = await Promise.all(paths.map((p) => realpath(p)));
    if (
      length !== Number(before.size) ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== named.size ||
      before.mtimeNs !== named.mtimeNs ||
      before.ctimeNs !== named.ctimeNs ||
      before.ino !== named.ino ||
      before.dev !== named.dev ||
      named.isSymbolicLink() ||
      (await realpath(requested)) !== canonical ||
      roots.some((r, i) => r !== currentRoots[i])
    )
      throw error("读取期间文件或目录发生变化。");
    const data = buffer.subarray(0, length);
    return {
      data,
      fileName: basename(requested),
      mimeType: kind === "image" ? imageType(data) : "application/octet-stream",
    };
  } catch (e) {
    if (e?.message?.startsWith("附件读取失败：")) throw e;
    throw error("文件读取失败或读取期间发生变化。");
  } finally {
    await file?.close();
  }
}
