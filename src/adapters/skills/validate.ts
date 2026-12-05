import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { validateSkillContent } from "@mastra/core/skills";
import { parse } from "yaml";

/** Largest prefix of SKILL.md that is read; frontmatter must close within it. */
const MAX_READ_BYTES = 64 * 1024;
/** Spec limits from the Agent Skills open standard. */
const NAME_MAX = 64;
const DESCRIPTION_MAX = 1024;
const COMPATIBILITY_MAX = 500;
/** Lowercase letters and digits, single hyphens between them. */
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Metadata a valid skill exposes before activation. */
export interface SkillHeader {
  /** Skill name, equal to its folder name. */
  name: string;
  /** Skill description used for discovery. */
  description: string;
}

/** Outcome of validating one skill folder. */
export type SkillValidation = { ok: true; info: SkillHeader } | { ok: false; reasons: string[] };

/**
 * Validates the SKILL.md of one skill folder against the Agent Skills standard and
 * Mastra's own validator. Collects every problem instead of stopping at the first.
 * Never throws: a broken skill is reported through `reasons`.
 *
 * @param dir Absolute path of the skill folder; its basename must equal the skill name.
 * @returns `{ ok: true, info }` for a valid skill, otherwise `{ ok: false, reasons }`.
 */
export async function validateSkillDir(dir: string): Promise<SkillValidation> {
  try {
    const read = await readSkillFile(join(dir, "SKILL.md"));
    if (!read.ok) return read;
    return validateContent(read.text, basename(dir));
  } catch (err) {
    return { ok: false, reasons: [`unexpected validation failure: ${describe(err)}`] };
  }
}

/**
 * Reads at most {@link MAX_READ_BYTES} of SKILL.md.
 * @param file Path of the SKILL.md file.
 * @returns The text, or the reason it could not be read.
 */
async function readSkillFile(
  file: string,
): Promise<{ ok: true; text: string } | { ok: false; reasons: string[] }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.alloc(MAX_READ_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_READ_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (text.trim() === "") {
      return { ok: false, reasons: ["SKILL.md is empty"] };
    }
    return { ok: true, text };
  } catch (err) {
    if (isNotFound(err)) {
      return { ok: false, reasons: ["SKILL.md is missing"] };
    }
    return { ok: false, reasons: [`SKILL.md is unreadable: ${describe(err)}`] };
  } finally {
    await handle?.close();
  }
}

/**
 * Parses the frontmatter and applies every rule.
 * @param text Start of the SKILL.md file.
 * @param folder Folder name the skill must match.
 * @returns Validation outcome with all reasons.
 */
function validateContent(text: string, folder: string): SkillValidation {
  const block = extractFrontmatter(text);
  if (block === undefined) {
    return { ok: false, reasons: ["SKILL.md has no closed YAML frontmatter (--- ... ---)"] };
  }
  let data: unknown;
  try {
    data = parse(block);
  } catch (err) {
    return { ok: false, reasons: [`malformed YAML frontmatter: ${describe(err)}`] };
  }
  if (!isRecord(data)) {
    return { ok: false, reasons: ["frontmatter must be a YAML mapping"] };
  }
  const reasons = [...fieldReasons(data, folder), ...mastraReasons(block, folder)];
  const unique = [...new Set(reasons)];
  if (unique.length > 0) {
    return { ok: false, reasons: unique };
  }
  return {
    ok: true,
    info: { name: String(data.name), description: String(data.description) },
  };
}

/**
 * Returns the YAML between the opening and closing `---` lines, or undefined.
 * @param text File text.
 * @returns The frontmatter text without delimiters, or undefined when not closed.
 */
function extractFrontmatter(text: string): string | undefined {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return undefined;
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end === -1) {
    return undefined;
  }
  return lines.slice(1, end).join("\n");
}

/**
 * Applies the field rules of the Agent Skills standard.
 * @param data Parsed frontmatter mapping.
 * @param folder Folder name the skill must match.
 * @returns One reason per violated rule.
 */
function fieldReasons(data: Record<string, unknown>, folder: string): string[] {
  return [
    ...nameReasons(data.name, folder),
    ...requiredTextReasons("description", data.description, DESCRIPTION_MAX),
    ...optionalTextReasons("compatibility", data.compatibility, COMPATIBILITY_MAX),
    ...optionalTextReasons("license", data.license, undefined),
    ...optionalTextReasons("allowed-tools", data["allowed-tools"], undefined),
    ...metadataReasons(data.metadata),
  ];
}

/**
 * Checks the `name` field.
 * @param value Raw value of the field.
 * @param folder Folder name the name must equal.
 * @returns Reasons, empty when valid.
 */
function nameReasons(value: unknown, folder: string): string[] {
  if (value === undefined || value === null || value === "") {
    return ["name is required"];
  }
  if (typeof value !== "string") {
    return ["name must be a string"];
  }
  const reasons: string[] = [];
  if (value.length > NAME_MAX) {
    reasons.push(`name must be at most ${NAME_MAX} characters`);
  }
  if (!NAME_PATTERN.test(value)) {
    reasons.push(
      "name may only use lowercase letters, digits and single hyphens, without leading or trailing hyphen",
    );
  }
  if (value !== folder) {
    reasons.push(`name "${value}" must match the folder name "${folder}"`);
  }
  return reasons;
}

/**
 * Checks a required text field with a length limit.
 * @param field Field name for messages.
 * @param value Raw value.
 * @param max Maximum length in characters.
 * @returns Reasons, empty when valid.
 */
function requiredTextReasons(field: string, value: unknown, max: number): string[] {
  if (value === undefined || value === null) {
    return [`${field} is required`];
  }
  if (typeof value !== "string" || value.trim() === "") {
    return [`${field} must be a non-empty string`];
  }
  return value.length > max ? [`${field} must be at most ${max} characters`] : [];
}

/**
 * Checks an optional text field; only the type and, when given, the length are checked.
 * @param field Field name for messages.
 * @param value Raw value; undefined is allowed.
 * @param max Maximum length in characters, or undefined for no limit.
 * @returns Reasons, empty when valid.
 */
function optionalTextReasons(field: string, value: unknown, max: number | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  if (typeof value !== "string") {
    return [`${field} must be a string`];
  }
  return max !== undefined && value.length > max
    ? [`${field} must be at most ${max} characters`]
    : [];
}

/**
 * Checks the optional `metadata` map, which must map strings to strings.
 * @param value Raw value; undefined is allowed.
 * @returns Reasons, empty when valid.
 */
function metadataReasons(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!isRecord(value)) {
    return ["metadata must be a mapping of strings to strings"];
  }
  return Object.entries(value)
    .filter(([, v]) => typeof v !== "string")
    .map(([k]) => `metadata.${k} must be a string`);
}

/**
 * Runs Mastra's validator on the frontmatter block and returns its errors.
 * @param block Frontmatter text without delimiters.
 * @param folder Folder name the skill must match.
 * @returns Mastra's error messages.
 */
function mastraReasons(block: string, folder: string): string[] {
  const content = `---\n${block}\n---\n`;
  const result = validateSkillContent({ content, directoryName: folder });
  return result.valid ? [] : result.errors;
}

/**
 * Narrows a parsed YAML value to a plain mapping.
 * @param value Any parsed value.
 * @returns True for non-null, non-array objects.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Detects a missing-file error from Node.
 * @param err Error thrown by fs.
 * @returns True when the error code is ENOENT.
 */
function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Renders an unknown error as text.
 * @param err Error or other thrown value.
 * @returns The error message or the stringified value.
 */
function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
