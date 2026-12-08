import fs from "fs";
import path from "path";
import { PluginOption } from "vite";
import type { Manifest, Plugin } from "vite";
import { optimize } from "wa-map-optimizer";
import crypto from "crypto";
import { ITiledMap } from "@workadventure/tiled-map-type-guard";
import { OptimizeOptions } from "wa-map-optimizer/dist/guards/libGuards.js";
import { getPublicRepositoryUrl } from "./repositoryUrl.js";
export { OptimizeOptions, LogLevel } from "wa-map-optimizer/dist/guards/libGuards.js";

export type WaMapOptimizerOptions = {
    playUrl?: string;
    // Value of the "mapLink" property added to maps that do not define one.
    // Defaults to the git "origin" repository URL, if publicly accessible. Set to false to disable.
    mapLink?: string | false;
} & OptimizeOptions;

// Shared state used to accumulate optimization errors across every map plugin
// so that the build can process all maps and print a single report at the end.
type OptimizationError = {
    mapPath: string;
    error: unknown;
};

type OptimizationReport = {
    total: number;
    completed: number;
    errors: OptimizationError[];
};

// Short, single-line description of an error, used for the live progress logs.
function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// Full description of an error, preserving the stack trace and the whole
// `cause` chain so no debugging information is lost in the final report.
function formatError(error: unknown, indent = "      "): string {
    if (!(error instanceof Error)) {
        return indent + String(error);
    }

    const lines = (error.stack ?? `${error.name}: ${error.message}`).split("\n").map((line) => indent + line);

    let result = lines.join("\n");

    if (error.cause !== undefined) {
        result += "\n" + indent + "Caused by:\n" + formatError(error.cause, indent + "  ");
    }

    return result;
}

function printOptimizationReport(report: OptimizationReport): void {
    const failedByMap = new Map<string, unknown[]>();
    for (const { mapPath, error } of report.errors) {
        const errors = failedByMap.get(mapPath) ?? [];
        errors.push(error);
        failedByMap.set(mapPath, errors);
    }

    const failedCount = failedByMap.size;
    const successCount = report.total - failedCount;

    console.log("");
    console.log("========================================");
    console.log(" Map optimization report");
    console.log("========================================");
    console.log(`  ${report.total} map(s) processed, ${successCount} succeeded, ${failedCount} failed.`);

    if (failedCount === 0) {
        console.log("  ✓ All maps optimized successfully.");
        console.log("");
        return;
    }

    console.log("");
    console.error(`  ✗ ${failedCount} map(s) failed to optimize:`);
    for (const [mapPath, errors] of failedByMap) {
        console.error("");
        console.error(`  • ${mapPath}`);
        for (const error of errors) {
            console.error(formatError(error));
        }
    }
    console.log("");
}

// Records an error against the given map and, once every map plugin has
// finished, prints the aggregated report and fails the build if needed.
function finishOptimization(report: OptimizationReport): void {
    printOptimizationReport(report);

    const failedMaps = new Set(report.errors.map(({ mapPath }) => mapPath));
    if (failedMaps.size > 0) {
        throw new Error(
            `Map optimization failed for ${failedMaps.size} map(s). See the map optimization report above for details.`
        );
    }
}

export function getMaps(mapDirectory = "."): Map<string, ITiledMap> {
    let mapFiles = new Map<string, ITiledMap>();

    for (const file of fs.readdirSync(mapDirectory)) {
        const fullPath = mapDirectory + "/" + file;
        if (mapDirectory && fs.lstatSync(fullPath).isDirectory() && file !== "dist" && file !== "node_modules") {
            mapFiles = new Map([...mapFiles, ...getMaps(fullPath)]);
        } else {
            const map = isMapFile(fullPath);
            if (!map) {
                continue;
            }
            mapFiles.set(fullPath, map);
        }
    }

    return mapFiles;
}

function isMapFile(filePath: string): ITiledMap | undefined {
    if (!filePath.endsWith(".tmj")) {
        return undefined;
    }

    let object: unknown;

    try {
        object = JSON.parse(fs.readFileSync(filePath).toString());
    } catch (error) {
        throw new Error(`Error on ${filePath} map file`, { cause: error });
    }

    const mapFile = ITiledMap.safeParse(object);

    if (!mapFile.success) {
        console.error(`${filePath} is not a compatible map file, the file will be skip`);
        console.error(JSON.stringify(mapFile.error.issues));
        return undefined;
    }

    return mapFile.data;
}

export function getMapsScripts(maps: Map<string, ITiledMap>): { [entryAlias: string]: string } {
    const { scripts } = getMapsScriptsWithAliases(maps);
    return scripts;
}

// Internal function that returns both scripts and the path-to-alias mapping
function getMapsScriptsWithAliases(maps: Map<string, ITiledMap>): {
    scripts: { [entryAlias: string]: string };
    scriptPathToAlias: Map<string, string>;
} {
    const scripts: { [entryAlias: string]: string } = {};
    const scriptPathToAlias = new Map<string, string>();
    const aliasCount = new Map<string, number>();

    for (const [mapPath, map] of maps) {
        if (!map.properties) {
            continue;
        }

        const scriptProperty = map.properties.find((property) => property.name === "script");

        if (!scriptProperty || typeof scriptProperty.value !== "string") {
            continue;
        }

        const scriptAbsolutePath = path.resolve(path.dirname(mapPath), scriptProperty.value);

        // Check if this script path has already been registered
        if (scriptPathToAlias.has(scriptAbsolutePath)) {
            // Script is shared, skip adding it again
            continue;
        }

        // Create a unique alias for this script
        const scriptName = path.parse(scriptAbsolutePath).name;
        const scriptDir = path.basename(path.dirname(scriptAbsolutePath));
        const baseAlias = `${scriptDir}-${scriptName}`;

        // Handle alias collisions by appending parent directory names
        let uniqueScriptName = baseAlias;
        let currentPath = path.dirname(scriptAbsolutePath);

        while (aliasCount.has(uniqueScriptName)) {
            const parentDir = path.basename(path.dirname(currentPath));
            uniqueScriptName = `${parentDir}-${uniqueScriptName}`;
            currentPath = path.dirname(currentPath);
        }

        scripts[uniqueScriptName] = scriptAbsolutePath;
        scriptPathToAlias.set(scriptAbsolutePath, uniqueScriptName);
        aliasCount.set(uniqueScriptName, 1);
    }

    return { scripts, scriptPathToAlias };
}

export function getMapsOptimizers(maps: Map<string, ITiledMap>, options?: WaMapOptimizerOptions): PluginOption[] {
    const plugins: PluginOption[] = [];
    const baseDistPath = options?.output?.path ?? "dist";
    const playUrl = options?.playUrl ?? process.env.PLAY_URL ?? "https://play.workadventu.re";

    // Resolved lazily (only on build) and once for all maps, as it may call git and the network.
    let mapLinkPromise: Promise<string | undefined> | undefined;
    const getMapLink = () =>
        (mapLinkPromise ??=
            options?.mapLink === undefined ? getPublicRepositoryUrl() : Promise.resolve(options.mapLink || undefined));

    // Get the script path to alias mapping
    const { scriptPathToAlias } = getMapsScriptsWithAliases(maps);

    // Shared report accumulating errors across every map so that a failing map
    // does not abort the whole build. The last plugin to finish prints it.
    const report: OptimizationReport = {
        total: maps.size,
        completed: 0,
        errors: [],
    };

    for (const [mapPath, map] of maps) {
        const parsedMapPath = path.parse(mapPath);
        const mapName = parsedMapPath.name;
        const mapDirectory = parsedMapPath.dir;

        const distFolder = path.join(baseDistPath, mapDirectory);

        const optionsParsed: OptimizeOptions = {
            logs: 1,
            output: {
                path: distFolder,
                map: {
                    name: mapName,
                },
            },
            ...options,
        };

        if (!optionsParsed.output) {
            optionsParsed.output = {};
        }

        if (!optionsParsed.output.tileset) {
            optionsParsed.output.tileset = {};
        }

        optionsParsed.output.tileset.prefix = `${mapName}-chunk`;
        optionsParsed.output.tileset.suffix = crypto
            .createHash("shake256", { outputLength: 4 })
            .update(Date.now() + mapName)
            .digest("hex");

        plugins.push(
            mapOptimizer(
                mapPath,
                map,
                distFolder,
                structuredClone(optionsParsed),
                baseDistPath,
                playUrl,
                scriptPathToAlias,
                report,
                getMapLink
            )
        );
    }

    return plugins;
}

// Map Optimizer Vite Plugin
function mapOptimizer(
    mapPath: string,
    map: ITiledMap,
    distFolder: string,
    optimizeOptions: OptimizeOptions,
    baseDistPath: string,
    playUrl: string,
    scriptPathToAlias: Map<string, string>,
    report: OptimizationReport,
    getMapLink: () => Promise<string | undefined>
): Plugin {
    let resolvedOutDir: string | undefined;
    let resolvedAssetsDir: string | undefined;
    return {
        name: "map-optimizer",
        apply: "build",
        configResolved(config) {
            resolvedOutDir = path.resolve(config.root, config.build.outDir || baseDistPath);
            resolvedAssetsDir = config.build.assetsDir ?? "assets";
        },
        buildStart() {
            // Reset the shared report at the start of every build cycle so that
            // watch-mode rebuilds (which reuse these plugin instances) don't
            // carry over stale errors or an already-satisfied completion count.
            // buildStart runs for every plugin before any writeBundle, so these
            // idempotent resets are safe even though the state is shared.
            report.completed = 0;
            report.errors.length = 0;
        },
        load() {
            this.addWatchFile(mapPath);
        },
        async writeBundle() {
            try {
                await optimize(mapPath, optimizeOptions);

                const mapName = path.parse(mapPath).name;
                const mapExtension = path.parse(mapPath).ext;
                const optimizedMapFilePath = `${distFolder}/${mapName}${mapExtension}`;

                if (!fs.existsSync(distFolder)) {
                    throw new Error(`Cannot find ${distFolder} build folder`);
                }

                if (!fs.existsSync(optimizedMapFilePath)) {
                    throw new Error(`Unknown optimized map file on: ${optimizedMapFilePath}`);
                }

                const optimizedMapFile = await fs.promises.readFile(optimizedMapFilePath);
                const optimizedMapObject: unknown = JSON.parse(optimizedMapFile.toString());
                const optimizedMapResult = ITiledMap.safeParse(optimizedMapObject);

                if (!optimizedMapResult.success) {
                    throw new Error(`Optimized map file is invalid: ${optimizedMapFilePath}`, {
                        cause: optimizedMapResult.error,
                    });
                }
                const optimizedMap = optimizedMapResult.data;

                if (map.properties && !optimizedMap.properties) {
                    throw new Error("Undefined properties on map optimized! Something was wrong!");
                }
                const optimizedProperties = (optimizedMap.properties ??= []);

                const imageProperty = map.properties?.find((property) => property.name === "mapImage");

                if (imageProperty && typeof imageProperty.value === "string" && imageProperty.value !== "") {
                    const imagePath = path.resolve(path.dirname(mapPath), imageProperty.value);

                    if (fs.existsSync(imagePath)) {
                        const newMapImageName = `${mapName}${path.parse(imagePath).ext}`;
                        await fs.promises.copyFile(imagePath, `${distFolder}/${newMapImageName}`);

                        for (const property of optimizedProperties) {
                            if (property.name === "mapImage") {
                                property.value = newMapImageName;
                                break;
                            }
                        }
                    }
                }

                if (!optimizedProperties.some((property) => property.name === "mapLink")) {
                    const mapLink = await getMapLink();
                    if (mapLink) {
                        optimizedProperties.push({ name: "mapLink", type: "string", value: mapLink });
                    }
                }

                await fs.promises.mkdir(path.dirname(optimizedMapFilePath), { recursive: true });
                await fs.promises.writeFile(optimizedMapFilePath, JSON.stringify(optimizedMap));
            } catch (error) {
                // Record the failure and keep going so that every map is
                // processed; the aggregated report is printed in closeBundle.
                console.error(`[map-optimizer] Optimization failed for ${mapPath}: ${errorMessage(error)}`);
                report.errors.push({ mapPath, error });
            }
        },
        async closeBundle() {
            try {
                const mapName = path.parse(mapPath).name;
                const mapExtension = path.parse(mapPath).ext;
                const optimizedMapFilePath = `${distFolder}/${mapName}${mapExtension}`;

                if (!map?.properties) {
                    return;
                }

                if (!fs.existsSync(optimizedMapFilePath)) {
                    // If the optimized map is not found, nothing to update.
                    return;
                }

                const optimizedMapFile = await fs.promises.readFile(optimizedMapFilePath);
                const optimizedMapObject: unknown = JSON.parse(optimizedMapFile.toString());
                const optimizedMapResult = ITiledMap.safeParse(optimizedMapObject);

                if (!optimizedMapResult.success) {
                    throw new Error(`Optimized map file is invalid: ${optimizedMapFilePath}`, {
                        cause: optimizedMapResult.error,
                    });
                }
                const optimizedMap = optimizedMapResult.data;

                if (!optimizedMap.properties) {
                    throw new Error("Undefined properties on map optimized! Something was wrong!");
                }

                const scriptProperty = map.properties.find((property) => property.name === "script");

                if (!scriptProperty || typeof scriptProperty.value !== "string") {
                    return;
                }

                const outDir = resolvedOutDir ?? path.resolve(process.cwd(), baseDistPath);
                const assetsDir = resolvedAssetsDir ?? "assets";
                const assetsFolder = path.join(outDir, assetsDir);
                const scriptAbsolutePath = path.resolve(path.dirname(mapPath), scriptProperty.value);
                const uniqueScriptName = scriptPathToAlias.get(scriptAbsolutePath);

                if (!uniqueScriptName) {
                    throw new Error(`Cannot find alias for script: ${scriptAbsolutePath}`);
                }

                // Read manifest and/or scan assets
                let compiledJsBasename: string | undefined;
                let manifestPath = path.join(outDir, ".vite", "manifest.json");
                if (!fs.existsSync(manifestPath)) {
                    // Fallback for Vite 4 and earlier
                    manifestPath = path.join(outDir, "manifest.json");
                }
                if (fs.existsSync(manifestPath)) {
                    const manifestRaw = await fs.promises.readFile(manifestPath, "utf-8");
                    const manifest = JSON.parse(manifestRaw) as Manifest;
                    const manifestEntry = Object.values(manifest).find((entry) => {
                        const file = entry?.file;
                        if (typeof file !== "string") return false;
                        const base = path.basename(file);
                        return base.startsWith(`${uniqueScriptName}-`) && base.endsWith(".js");
                    });
                    if (manifestEntry?.file) {
                        compiledJsBasename = path.basename(manifestEntry.file);
                    }
                }

                if (!compiledJsBasename) {
                    const candidate = fs
                        .readdirSync(assetsFolder)
                        .find((asset) => asset.startsWith(`${uniqueScriptName}-`) && asset.endsWith(".js"));
                    if (!candidate) {
                        throw new Error(`Undefined ${uniqueScriptName} script file in ${assetsFolder}`);
                    }
                    compiledJsBasename = candidate;
                }

                // Generate HTML wrapper file alongside the JS, using same base name
                const htmlFileName = compiledJsBasename.replace(/\.js$/i, ".html");
                const htmlFilePath = `${assetsFolder}/${htmlFileName}`;
                const jsRelativePath = `./${compiledJsBasename}`;

                // Basic URL validation
                try {
                    new URL(playUrl);
                } catch (error) {
                    throw new Error(`Invalid playUrl: ${playUrl}`, { cause: error });
                }
                const htmlContent = `<!DOCTYPE html>\n<html>\n  <head>\n    <script src="${playUrl}/iframe_api.js"></script>\n    <script src="${jsRelativePath}" type="module"></script>\n  </head>\n  <body>\n\n  </body>\n</html>`;

                await fs.promises.writeFile(htmlFilePath, htmlContent);

                for (const property of optimizedMap.properties) {
                    if (property.name === "script") {
                        property.value = path.relative(distFolder, `${assetsFolder}/${htmlFileName}`);
                        break;
                    }
                }

                await fs.promises.writeFile(optimizedMapFilePath, JSON.stringify(optimizedMap));
            } catch (error) {
                console.error(`[map-optimizer] Post-processing failed for ${mapPath}: ${errorMessage(error)}`);
                report.errors.push({ mapPath, error });
            } finally {
                // closeBundle runs once per map after every writeBundle has
                // completed. The last map to reach this point prints the
                // aggregated report and fails the build if any map errored.
                report.completed++;
                if (report.completed >= report.total) {
                    finishOptimization(report);
                }
            }
        },
    };
}
