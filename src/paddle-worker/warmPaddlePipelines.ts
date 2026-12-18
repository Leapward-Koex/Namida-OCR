// Chromium can compile independent pipelines concurrently. JSEP will still create
// and dispatch all its own pipelines. No shader here is bound or dispatched.
const COMPILERS = 4;
const BUDGET_MS = 1250;

interface Program { label: string; code: string }
export interface PipelineDevice {
    features: { has(name: string): boolean };
    createShaderModule(descriptor: Program): unknown;
    createComputePipelineAsync(descriptor: {
        label: string; layout: 'auto'; compute: { module: unknown; entryPoint: 'main' };
    }): Promise<unknown>;
    pushErrorScope(filter: 'validation' | 'out-of-memory' | 'internal'): void;
    popErrorScope(): Promise<{ message: string } | null>;
}

/** Best effort on Windows Chromium. Keep smaller machines on normal lazy compilation. */
export async function warmPaddlePipelines(device: PipelineDevice, url: string): Promise<void> {
    const { deviceMemory = 0 } = navigator as Navigator & { deviceMemory?: number };
    if (!/Windows NT/.test(navigator.userAgent) || navigator.hardwareConcurrency < 8 || deviceMemory < 8
        || typeof device.createComputePipelineAsync !== 'function') return;

    const controller = new AbortController();
    const deadline = performance.now() + BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let scoped = false;
    const timeout = new Promise<void>(resolve => {
        timer = setTimeout(resolve, BUDGET_MS);
    });
    async function prepare() {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) return;
        const programs: Program[] = await response.json();
        if (controller.signal.aborted || !Array.isArray(programs)) return;

        // Match JSEP ProgramManager.build byte for byte, including the newline
        // at the start of each bundled program body.
        const directives = [];
        if (device.features.has('shader-f16')) directives.push('enable f16;');
        if (device.features.has('subgroups')) directives.push('enable subgroups;');
        const prefix = directives.join('\n');
        device.pushErrorScope('validation');
        scoped = true;
        let next = 0;
        async function compile() {
            while (!controller.signal.aborted && next < programs.length && performance.now() < deadline) {
                const { label, code } = programs[next++];
                const module = device.createShaderModule({ label, code: prefix + code });
                await device.createComputePipelineAsync({ label, layout: 'auto', compute: { module, entryPoint: 'main' } });
            }
        }
        await Promise.all(Array.from({ length: COMPILERS }, compile));
    }

    try {
        await Promise.race([prepare(), timeout]);
    } catch {
        // Missing hints or a rejected compiler request leave ORT's normal path intact.
    } finally {
        clearTimeout(timer);
        controller.abort();
        // Pop synchronously before inference can push its own scopes. Never
        // extend the deadline waiting for the compiler or its error report.
        if (scoped) void device.popErrorScope().catch(() => {});
    }
}
