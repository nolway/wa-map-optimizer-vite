import { execFileSync } from "child_process";

// Turns a git remote (https, ssh:// or scp-like "git@host:owner/repo.git") into the
// repository web page URL. Credentials embedded in the remote are never kept.
export function remoteToHttps(remote: string): string | undefined {
    const trimmed = remote.trim();
    const scpLike = /^[^@/\s]+@([^:/\s]+):([^/].*)$/.exec(trimmed);
    let url: URL;
    try {
        url = new URL(scpLike ? `ssh://${scpLike[1]}/${scpLike[2]}` : trimmed);
    } catch {
        return undefined;
    }

    if (!["https:", "http:", "ssh:"].includes(url.protocol)) {
        return undefined;
    }

    const repositoryPath = url.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
    if (repositoryPath.split("/").filter(Boolean).length < 2) {
        return undefined;
    }

    // The SSH port has nothing to do with the web server port.
    return `https://${url.protocol === "ssh:" ? url.hostname : url.host}${repositoryPath}`;
}

function skip(reason: string): undefined {
    console.log(`[map-optimizer] No mapLink property added: ${reason}`);
    return undefined;
}

// Returns the web URL of the "origin" remote, only if anyone can open it without logging in.
export async function getPublicRepositoryUrl(cwd = process.cwd()): Promise<string | undefined> {
    let remote: string;
    try {
        remote = execFileSync("git", ["remote", "get-url", "origin"], {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        });
    } catch {
        return skip("no 'origin' git remote found.");
    }

    const url = remoteToHttps(remote);
    if (!url) {
        // Do not print the remote itself: it may contain a token.
        return skip("the 'origin' git remote is not a recognized repository URL.");
    }

    if (url.toLowerCase() === "https://github.com/workadventure/map-starter-kit") {
        return skip("this is a clone of the map-starter-kit template, not your own repository.");
    }

    try {
        // Private repositories answer 404 (GitHub, Gitea) or redirect to a login page (GitLab).
        const response = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000) });
        if (response.status !== 200) {
            return skip(`${url} is not publicly accessible (HTTP ${response.status}).`);
        }
    } catch (error) {
        return skip(`could not reach ${url} (${error instanceof Error ? error.message : String(error)}).`);
    }

    console.log(`[map-optimizer] Adding mapLink property: ${url}`);
    return url;
}
