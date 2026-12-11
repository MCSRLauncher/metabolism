import { defineGoal, type VersionOutput } from "#core/goal.ts";
import { defineProvider } from "#core/provider.ts";
import { GitHubRelease } from "#schema/githubReleaseRef.ts";
import { SpeedrunMapIndex } from "#schema/speedrun/mapsIndex.ts";
import rawMaps from "../../../packs/practiceMaps.json" with { type: "json" };

interface PracticeMapInfo {
	type: string,
	target: string,
	regex?: string,
	targetVersion?: string,
	name: string,
	authors: string[],
	description: string,
	versions: string[]
}

const maps: PracticeMapInfo[] = rawMaps as PracticeMapInfo[];

const providor = defineProvider({
	id: "practice-maps",
	async provide(http) {
		return Promise.all(maps.map(async map => {
			if (map.type == "github") {
				const response = (await http.getCached(new URL(`https://api.github.com/repos/${map.target}/releases${map.targetVersion ? `/tags/${map.targetVersion}` : ""}`), `practicemap-${map.type}-${map.target.replace("/", "_")}.json`)).json()
				const assets = GitHubRelease.parse(
					Array.isArray(response) ? response[0] : response
				).assets;

				const targetZip = assets.find(a => (a.content_type == "application/x-zip-compressed" || a.content_type == "application/zip") && (!map.regex || new RegExp(map.regex).test(a.name)));
				if (!targetZip) return null;

				return {
					map: map,
					source: `https://github.com/${map.target}`,
					res: targetZip
				};
			} else {
				throw "Illegal map type argument";
			}
		}));
	}
});

export default defineGoal({
	id: "org.mcsr.maps.practice",
	name: "Practice Maps",
	provider: providor,
	generate(info): VersionOutput[] {
		const result: SpeedrunMapIndex[] = [];

		for (const mapInfo of info) {
			if (!mapInfo) continue;
			result.push({
				name: mapInfo.map.name,
				description: mapInfo.map.description,
				authors: mapInfo.map.authors,
				sources: mapInfo.source,
				versions: mapInfo.map.versions,
				downloadUrl: mapInfo.res.browser_download_url,
				downloadSize: mapInfo.res.size,
			})
		}

		let releaseTime: Date | null = null;
		info.forEach(i => {
			if (!i) return;
			if (!releaseTime || +releaseTime < i.res.updated_at.getTime()) {
				releaseTime = i.res.updated_at;
			}
		})
		if (!releaseTime) releaseTime = new Date();

		return [{
			version: "verified",
			releaseTime: releaseTime.toISOString(),
			maps: result
		}];
	},
	recommend: () => false
});