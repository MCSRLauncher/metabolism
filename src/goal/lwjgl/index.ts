import { setIfAbsent } from "#common/general.ts";
import { isLWJGL2, isLWJGL2Dependency, isLWJGL3 } from "#common/transformation/maven.ts";
import { isPlatformLibrary, transformPistonArtifact } from "#common/transformation/pistonMeta.ts";
import { defineGoal, type VersionOutput } from "#core/goal.ts";
import { moduleLogger } from "#core/logger.ts";
import { replaceLibraries } from "#goal/packs/extraNatives.ts";
import pistonMetaGameVersions from "#provider/gameVersions/index.ts";
import type { VersionFileArtifact, VersionFileDependency, VersionFileLibrary, VersionFilePlatform } from "#schema/format/v1/versionFile.ts";
import { MavenArtifactRef } from "#schema/mavenArtifactRef.ts";
import { PistonRule, PistonVersion } from "#schema/pistonMeta/pistonVersion.ts";
import { deepEquals } from "bun";
import { groupBy } from "es-toolkit";
import { isEmpty } from "es-toolkit/compat";

const logger = moduleLogger();

const lwjgl3 = defineGoal({
	id: "org.lwjgl3",
	name: "LWJGL 3",
	provider: pistonMetaGameVersions,

	generate: data => generate(data, ["org.lwjgl"], isLWJGL3, () => false),
	recommend: () => false,
});

const lwjgl2 = defineGoal({
	id: "org.lwjgl",
	name: "LWJGL 2",
	provider: pistonMetaGameVersions,

	generate: data => generate(data, ["org.lwjgl3"], isLWJGL2, isLWJGL2Dependency),
	recommend: () => false,
});

export default [lwjgl3, lwjgl2];

type VersionNamePredicate = (name: MavenArtifactRef) => boolean;

interface LWJGLVersion {
	modules: Map<string, LWJGLModule>;
	firstSeen: Date;
	used: boolean;
	preferSplit?: boolean;
}

export type ArtifactWithClassifier = VersionFileArtifact & { classifier: string; };

interface NamedArtifact {
	artifact: VersionFileArtifact;
	name: MavenArtifactRef;
}

interface LWJGLModule {
	javaCode?: NamedArtifact;
	nativeCode: Map<VersionFilePlatform, NamedArtifact>;
	rules?: Array<PistonRule>;
}

function generate(data: PistonVersion[], conflictUIDs: string[], filter: VersionNamePredicate, filterDep: VersionNamePredicate): VersionOutput[] {
	const versions: Map<string, LWJGLVersion> = new Map;
	const sharedDeps: Map<string, LWJGLModule> = new Map;

	for (const gameVersion of data) {
		for (const lib of gameVersion.libraries) {
			let target: Map<string, LWJGLModule>;

			// NOTE: in case Mojang is using some modified builds and adding a suffix to the version,
			// we remove the suffix for the key to avoid it being considered a distinct version of LWJGL
			const key = lib.name.version.split("-", 1)[0]!;

			if (filter(lib.name)) {
				const version = setIfAbsent(
					versions,
					key,
					{ modules: new Map, used: false, firstSeen: new Date("") }
				);

				// always set - we are going from newest to oldest and want the oldest to have the final say
				version.firstSeen = gameVersion.releaseTime;
				version.used ||= !isPlatformLibrary(lib);

				target = version.modules;
			} else if (filterDep(lib.name))
				target = sharedDeps;
			else
				continue;

			const module = setIfAbsent(
				target,
				lib.name.format(["group", "artifact"]), // org.lwjgl:lwjgl-thing
				{ nativeCode: new Map, rules: lib.rules }
			);
            if (lib.rules && module.rules && !deepEquals(lib.rules, module.rules)) module.rules = undefined;

			if (lib.downloads?.artifact) {
				const artifact = transformPistonArtifact(lib.downloads.artifact);
				const classifier = lib.name.classifier;

				if (classifier) {
					const platform = mapClassifier(classifier);

					if (platform)
						setIfAbsent(module.nativeCode, platform, { artifact, name: lib.name });
					else
						logger.warn(`Could not determine platform from LWJGL classifier: '${lib.name.classifier}'`);

					continue;
				} else if (!module.javaCode)
					module.javaCode = { artifact, name: lib.name };
			}

			const classifierLookup = lib.downloads?.classifiers;

			if (lib.natives && !isEmpty(classifierLookup)) {
				for (const [platform, classifier] of Object.entries(lib.natives)) {
					if (!Object.hasOwn(classifierLookup, classifier))
						continue;

					const artifact = transformPistonArtifact(classifierLookup[classifier]!);

					setIfAbsent(
						module.nativeCode,
						platform as keyof typeof lib.natives,
						{ artifact, name: MavenArtifactRef.parse(lib.name.format(["group", "artifact", "version"]) + ":" + classifier) }
					);
				}

				continue;
			}
		}
	}

	const conflicts: VersionFileDependency[] = conflictUIDs.map(uid => ({ uid }));
	const result = versions.entries()
		.filter(([_, version]) => version.used)
		.map(([versionKey, version]): VersionOutput => {
			const transformModule = (module: LWJGLModule): VersionFileLibrary[] => {
				if (version.preferSplit)
					return transformModuleSplit(module);
				else
					return transformModuleMerged(module);
			};

			return {
				version: versionKey,
				releaseTime: version.firstSeen.toISOString(),
				type: "release",

				conflicts,
				volatile: true,

				libraries: replaceLibraries([
					...sharedDeps.values().flatMap(transformModule),
					...version.modules.values().flatMap(transformModule),
				])
			};
		});

	return [...result];
}

function transformModuleMerged(module: LWJGLModule): VersionFileLibrary[] {
	const result: VersionFileLibrary[] = [];

	if (module.javaCode !== undefined)
		result.push({ name: module.javaCode.name.value, downloads: { artifact: module.javaCode.artifact }, rules: module.rules });

	if (!isEmpty(module.nativeCode)) {
		const byBaseName = groupBy(
			[...module.nativeCode.entries()],
			([_, native]) =>
				native.name.format(["group", "artifact", "version"]),
		);

		for (const [baseName, entries] of Object.entries(byBaseName)) {
			const classifiers = Object.fromEntries(
				entries.map(([_, artifact]) => [
					artifact.name.classifier,
					artifact.artifact,
				]),
			);

			const natives = Object.fromEntries(
				entries.map(([platform, artifact]) => [platform, artifact.name.classifier])
			);

			result.push({ name: baseName, downloads: { classifiers }, natives, rules: module.rules });

		}
	}

	return result;
}

function transformModuleSplit(module: LWJGLModule): VersionFileLibrary[] {
	const result: VersionFileLibrary[] = [];

	if (module.javaCode !== undefined)
		result.push({ name: module.javaCode.name.value, downloads: { artifact: module.javaCode.artifact } });

	for (const [platform, artifact] of module.nativeCode) {
		result.push({
			name: artifact.name.value,
			downloads: { artifact: artifact.artifact },
			rules: [{
				action: "allow",
				os: { name: platform }
			}]
		});
	}

	return result;
}

function mapClassifier(classifier: string): VersionFilePlatform | undefined {
	const prefix = "natives-";

	if (!classifier.startsWith(prefix))
		return undefined;

	classifier = classifier.substring(prefix.length);

	const optionalSuffix = "-patch";

	if (classifier.endsWith(optionalSuffix))
		classifier = classifier.slice(0, -optionalSuffix.length);

	switch (classifier) {
		case "windows":
		case "windows-x86":
		case "windows-arm64":
		case "osx":
		case "linux":
		case "linux-arm64":
		case "linux-arm32":
		case "freebsd":
			return classifier;

		case "macos": return "osx";
		case "macos-arm64": return "osx-arm64";
	}

	return undefined;
}
