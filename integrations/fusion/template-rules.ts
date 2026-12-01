import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Request } from "./request.ts";

const website = {
  name: "batch-company-website-generator",
  sections: [
    /Document Parsing Contract/,
    /Responsive Requirements/,
    /Accessibility & Constraints/,
    /Reveal Robustness Rules/,
  ],
  guidance: [
    "先整理一份内容映射，按原文顶层章节规划页面，保持顺序，在页面中保留有据可查的功能、品牌和业务主题。只有原文含 Contact 时才创建联系页。",
    "按设计需要安排响应式层级、键盘焦点、减少动画偏好和图片回退。过渡后仍应显示全部内容，CSS 针对实际使用的选择器和多种窗口宽度。",
    "在本工单工作区生成本地静态入口，只使用已有获准的本地素材。工单的本地范围覆盖生产 Skill 中的出图、建仓、提交、推送、发布与全局台账步骤。",
  ],
};

const android = {
  name: "ios-androidization",
  sections: [/9 步流水线/, /前置步骤：iOS 去内购/, /后续步骤/],
  guidance: [
    "检查 Flutter 工具链及仓库已记录版本、iOS 包信息、是否已有 Android 工程和去内购基线证据。计划中逐项列出 AndroidManifest、Gradle、包名/namespace、Kotlin 入口和启动图标的现状及待验证项。",
    "依据现有功能列检查点。相册按系统选择器与 MediaStore 检查权限。AI 内容按能否举报和隐藏检查。若项目含语音，核对 RecognitionService 可见性与英语识别选项。检查面向用户的 iOS 专有文案。",
    "仅记录证据、缺失的材料和将来经过签批的执行步骤。当前轮不得克隆仓库、运行脚本、修改项目、出图、打包、清理目录或提交推送。",
  ],
};

function sourceOf(paths: Array<string | undefined>, name: string, sections: RegExp[]) {
  for (const file of paths) {
    if (!file || !isAbsolute(file)) continue;
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      const text = readFileSync(file, "utf8");
      if (!text.split(/\r?\n/).includes(`name: ${name}`)) continue;
      return {
        revision: createHash("sha256").update(text).digest("hex").slice(0, 12),
        sections: text
          .split(/\r?\n/)
          .filter((line) => /^#{1,6} /.test(line) && sections.some((pattern) => pattern.test(line)))
          .slice(0, 12),
      };
    } catch {
      // A missing or unreadable local installation leaves the pinned template guidance available.
    }
  }
  return null;
}

export function templateRules(template: Request["template"]) {
  const home = homedir();
  const profile = process.env.DSH_HOME || join(home, ".dsh");
  const policy = template === "website-preview" ? website : android;
  const paths =
    template === "website-preview"
      ? [process.env.FUSION_WEBSITE_SKILL_FILE, join(profile, "skills", policy.name, "SKILL.md")]
      : [
          process.env.FUSION_ANDROID_SKILL_FILE,
          join(profile, "skills", policy.name, "SKILL.md"),
          join(home, ".cursor", "skills", policy.name, "SKILL.md"),
          ...(process.platform === "win32" ? ["D:/Work/ios-androidization/ios-androidization/SKILL.md"] : []),
        ];
  return { name: policy.name, source: sourceOf(paths, policy.name, policy.sections), guidance: policy.guidance };
}
