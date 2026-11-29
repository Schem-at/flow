/**
 * Tool execution adapter (remote-tools design §9).
 *
 * Delegates compilation, Format-3 input validation (with Nucleation's live
 * block catalog), Release-profile DCE/folding, and Psychoscript VM execution
 * to the unified `flowExecutor.ts`, then encodes §9 `ToolOutputEntry[]`
 * (and optional legacy `output` for POST /api/execute/tool).
 */
import {
    encodePng,
    exportSchematicBytes,
    toolOutputPorts,
    type SchematicExportFormat,
    type ToolOutputPort,
} from "@flow/core";
import {
    createServerExecutionContext,
    DEFAULT_MAX_OUTPUT_BYTES,
    executeFlowCore,
    FlowExecutionError,
    isNativeSchematicLike,
    toBytes,
} from "./flowExecutor.js";
import {
    ToolRunError,
    type ToolOutputEntry,
    type ToolRunResult,
} from "./toolJobs.js";

export const MAX_TOOL_OUTPUT_BYTES = DEFAULT_MAX_OUTPUT_BYTES;

export interface ExecuteToolOptions {
    /** Legacy: serialize the whole result generically into `legacy`. */
    general?: boolean;
    /** Skin assets resolved by the trusted host before isolated execution. */
    skinProfiles?: Record<string, { skin: string; name: string; slim: boolean }>;
    /** Whole-run progress, 0..1, from the runtime's phases and the tool's own progress() calls. */
    onProgress?: (fraction: number, message?: string) => void;
}

function mapCoreError(error: unknown): ToolRunError {
    if (error instanceof ToolRunError) return error;
    if (error instanceof FlowExecutionError) {
        switch (error.code) {
            case "INVALID_INPUT":
            case "INVALID_FLOW_FORMAT":
                return new ToolRunError("validation", error.message);
            case "EXECUTION_TIMEOUT":
                return new ToolRunError("timeout", error.message);
            case "OUTPUT_TOO_LARGE":
                return new ToolRunError("output_too_large", error.message);
            case "COMPILE_ERROR":
                return new ToolRunError("execution_failed", `The tool graph does not compile: ${error.message}`);
            default:
                return new ToolRunError("execution_failed", error.message);
        }
    }
    const message = (error as Error)?.message ?? "Tool execution failed.";
    return new ToolRunError(
        /time\s*(?:out|limit)|timed?\s*out/i.test(message) ? "timeout" : "execution_failed",
        message,
    );
}

/** Called inside the execution worker, never on the HTTP thread. */
export async function executeTool(
    graph: any,
    inputs: Record<string, unknown>,
    timeout: number,
    options: ExecuteToolOptions | boolean = {},
): Promise<ToolRunResult> {
    const opts: ExecuteToolOptions =
        typeof options === "boolean" ? { general: options } : options;

    let core;
    try {
        core = await executeFlowCore(
            {
                flow: graph,
                inputs,
                timeout,
                strictInputs: false,
                profile: "release",
                trace: false,
                skinProfiles: opts.skinProfiles,
                onProgress: opts.onProgress,
            },
            { returnRawOutputs: true, skipSerialize: true },
        );
    } catch (error) {
        throw mapCoreError(error);
    }

    const rawOutputs = core.rawOutputs ?? {};
    const values = core.validatedInputs;
    const context = await createServerExecutionContext({ skinProfiles: opts.skinProfiles });
    const blocks = context.Blocks as any;

    const outputs = serializeToolOutputs(graph, rawOutputs, values, blocks);
    const legacy = opts.general
        ? serializeGeneric(rawOutputs)
        : legacySchematic(rawOutputs, values, blocks);

    return { outputs, legacy };
}

// ── outputs[] ───────────────────────────────────────────────────────────────

const SCHEMATIC_FORMATS = new Set(["schem", "litematic", "schematic", "nbt", "mcstructure", "snapshot"]);
const IMAGE_FORMATS: Record<string, string> = {
    png: "png",
    jpg: "jpg",
    jpeg: "jpg",
    webp: "webp",
    gif: "gif",
};
const TEXT_FORMATS = new Set(["txt", "md", "csv", "mcfunction", "svg"]);

function base64(bytes: Uint8Array): string {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
        "base64",
    );
}

function schematicFormat(
    port: ToolOutputPort | undefined,
    values: Record<string, unknown>,
    graph: any,
): "schem" | "litematic" {
    const wanted =
        port?.format ??
        (typeof values.format === "string" ? values.format : undefined) ??
        graph?.metadata?.tool?.format;
    return wanted === "litematic" ? "litematic" : "schem";
}

function entry(
    name: string,
    kind: ToolOutputEntry["kind"],
    format: string,
    data: string,
): ToolOutputEntry {
    return { name, kind, format, filename: `${name}.${format}`, base64: data };
}

function serializeOne(
    name: string,
    value: unknown,
    port: ToolOutputPort | undefined,
    values: Record<string, unknown>,
    graph: any,
    blocks: any,
): ToolOutputEntry | null {
    if (value === undefined || value === null) return null;
    if (isNativeSchematicLike(value)) {
        const format = schematicFormat(port, values, graph);
        try {
            const bytes = exportSchematicBytes(value, format as SchematicExportFormat);
            return entry(name, "schematic", format, base64(bytes));
        } catch {
            return entry(name, "schematic", format, blocks.export(value, format).base64);
        }
    }
    // Ports typed as native editor values (animations, simulations …) are
    // interactive previews in the editor, not files a remote caller can use.
    if (port?.dataType === "native") return null;
    if (typeof value === "string") {
        return entry(name, "text", "txt", Buffer.from(value, "utf8").toString("base64"));
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return entry(name, "json", "json", Buffer.from(JSON.stringify(value)).toString("base64"));
    }
    const v = value as any;
    // Pixel images ({ width, height, data: RGBA }) — Blocks.image, Image.create …
    if (
        Number.isInteger(v.width) &&
        Number.isInteger(v.height) &&
        v.data !== undefined
    ) {
        const rgba = toBytes(v.data);
        if (rgba && rgba.byteLength === v.width * v.height * 4)
            return entry(name, "image", "png", base64(encodePng(v.width, v.height, new Uint8Array(rgba))));
    }
    // File-like values ({ base64 | data, format }) — Blocks.export, file assets …
    if (typeof v.format === "string" && (typeof v.base64 === "string" || v.data !== undefined)) {
        const format = v.format.toLowerCase().replace(/^\./, "");
        const bytes = typeof v.base64 === "string" ? null : toBytes(v.data);
        const data = typeof v.base64 === "string" ? v.base64 : bytes ? base64(bytes) : null;
        if (data !== null) {
            if (SCHEMATIC_FORMATS.has(format)) return entry(name, "schematic", format === "litematic" ? "litematic" : format, data);
            if (IMAGE_FORMATS[format]) return entry(name, "image", IMAGE_FORMATS[format], data);
            if (format === "json") return entry(name, "json", "json", data);
            if (TEXT_FORMATS.has(format)) return entry(name, "text", format === "md" ? "txt" : format === "svg" ? "txt" : format, data);
            return null;
        }
    }
    const bytes = toBytes(v);
    if (bytes) {
        if (port?.dataType === "schematic") return entry(name, "schematic", "schem", base64(bytes));
        return null;
    }
    try {
        return entry(name, "json", "json", Buffer.from(JSON.stringify(serializeGeneric(value))).toString("base64"));
    } catch {
        return null;
    }
}

/** Every output node of the graph becomes one outputs[] entry (§9). */
export function serializeToolOutputs(
    graph: any,
    result: Record<string, unknown>,
    values: Record<string, unknown>,
    blocks: any,
): ToolOutputEntry[] {
    const ports = new Map(toolOutputPorts(graph).map((p) => [p.name, p]));
    const outputs: ToolOutputEntry[] = [];
    let total = 0;
    for (const [name, value] of Object.entries(result)) {
        const out = serializeOne(name, value, ports.get(name), values, graph, blocks);
        if (!out) continue;
        total += Math.floor((out.base64.length * 3) / 4);
        if (total > MAX_TOOL_OUTPUT_BYTES)
            throw new ToolRunError(
                "output_too_large",
                "The tool's outputs exceed 20 MB. Try a smaller size.",
            );
        outputs.push(out);
    }
    if (!outputs.length)
        throw new ToolRunError(
            "execution_failed",
            "The tool produced no outputs that can be returned.",
        );
    return outputs;
}

// ── legacy payloads ─────────────────────────────────────────────────────────

function legacySchematic(result: any, values: Record<string, unknown>, blocks: any) {
    const schematic = result?.schematic;
    if (!schematic || !isNativeSchematicLike(schematic)) return null;
    return {
        ...blocks.export(schematic, values.format === "litematic" ? "litematic" : "schem"),
        metadata: {
            ...((result?.metadata as object) ?? {}),
            ...blocks.measure(schematic),
        },
    };
}

function serializeGeneric(value: any, depth = 0): any {
    if (depth > 20) throw new Error("Result nesting exceeds 20 levels.");
    if (value == null || typeof value !== "object") return value;
    if (typeof value.toSchematicB64 === "function")
        return { format: "schem", base64: value.toSchematicB64() };
    if (typeof value.toSchemB64 === "function")
        return { format: "schem", base64: value.toSchemB64() };
    if (typeof value.to_schematic === "function")
        return { format: "schem", base64: Buffer.from(value.to_schematic()).toString("base64") };
    if (value instanceof Uint8Array)
        return { format: "bin", base64: Buffer.from(value).toString("base64") };
    if (typeof value.worldSnapshotJson === "function")
        return { format: "json", value: JSON.parse(value.worldSnapshotJson()) };
    if (Array.isArray(value)) return value.map((v) => serializeGeneric(v, depth + 1));
    if (
        Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null
    )
        throw new Error(
            `Native result ${value.constructor?.name} needs an explicit export node for API use.`,
        );
    return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, serializeGeneric(v, depth + 1)]),
    );
}
