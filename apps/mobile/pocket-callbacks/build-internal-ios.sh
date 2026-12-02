#!/bin/bash
# Run in a fresh, dependency-installed release worktree. The output directory must be new.
set -euo pipefail
build=${1:?usage: build-internal-ios.sh BUILD ABSOLUTE_OUTPUT_DIRECTORY}
output=${2:?missing absolute output directory}
[[ $build =~ ^[1-9][0-9]*$ && $output == /* && ! -e $output ]]
cd "$(dirname "$0")/.."
[[ ! -e ios ]] || { echo "Use a fresh worktree with no generated ios project." >&2; exit 1; }
mkdir "$output"
release_config="${POCKET_RELEASE_ENV:-$HOME/.local/share/pocket-voice-callbacks/release.env}"
source "$release_config"
export T3_POCKET_CALLBACK_URL="${T3_POCKET_CALLBACK_URL:?missing callback URL}"
export T3_POCKET_CALLBACK_ENVIRONMENT_ID="${T3_POCKET_CALLBACK_ENVIRONMENT_ID:?missing environment ID}"
[[ $T3_POCKET_CALLBACK_URL == https://* ]]
export NODE_ENV=production APP_VARIANT=production CI=1
export T3CODE_IOS_PERSONAL_TEAM=1 T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=personal.costas.costascode
export T3CODE_IOS_APPLE_TEAM_ID=S7UDZBULTL T3CODE_MOBILE_UPDATES_ENABLED=0 MOBILE_VERSION_POLICY=fingerprint
export POCKET_IOS_BUILD="$build"
export POCKET_PROFILE="T3Code CostasCode AppStore"
helper="$HOME/.local/bin/apple-api-xcodebuild"
"$helper" --check
node_modules/.bin/expo prebuild --platform ios --no-install
node <<'JS'
const fs = require("node:fs");
const { IOSConfig } = require("expo/config-plugins");
const xcode = IOSConfig.XcodeUtils;
const project = xcode.getPbxproj(process.cwd());
const { target } = xcode.getApplicationNativeTarget({ project, projectName: "T3Code" });
const [, release] = xcode.getBuildConfigurationForListIdAndName(project, {
  configurationListId: target.buildConfigurationList,
  buildConfiguration: "Release",
});
Object.assign(release.buildSettings, {
  CODE_SIGN_STYLE: "Manual",
  CODE_SIGN_IDENTITY: '"Apple Distribution"',
  PROVISIONING_PROFILE_SPECIFIER: JSON.stringify(process.env.POCKET_PROFILE),
  CURRENT_PROJECT_VERSION: process.env.POCKET_IOS_BUILD,
});
fs.writeFileSync(project.filepath, project.writeSync());
JS
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $build" ios/T3Code/Info.plist
# Keep the callback/deep-link scheme accepted by the original personal release as well.
if ! /usr/libexec/PlistBuddy -c 'Print :CFBundleURLTypes:0:CFBundleURLSchemes' ios/T3Code/Info.plist | grep -Fq com.costas.t3code.voice; then
  /usr/libexec/PlistBuddy -c 'Add :CFBundleURLTypes:0:CFBundleURLSchemes: string com.costas.t3code.voice' ios/T3Code/Info.plist
fi
cp pocket-callbacks/ios-release/Podfile.lock ios/Podfile.lock
(cd ios && pod install --deployment)
swiftpm=ios/T3Code.xcworkspace/xcshareddata/swiftpm
mkdir -p "$swiftpm"
cp pocket-callbacks/ios-release/Package.resolved "$swiftpm/Package.resolved"
"$helper" -workspace ios/T3Code.xcworkspace -scheme T3Code -configuration Release \
  -destination 'generic/platform=iOS' -onlyUsePackageVersionsFromResolvedFile -derivedDataPath "$output/DerivedData" \
  -archivePath "$output/T3Code.xcarchive" -resultBundlePath "$output/archive.xcresult" archive
python3 - "$output/ExportOptions.plist" <<'PY'
import os
import plistlib
import sys

with open(sys.argv[1], "wb") as output:
    plistlib.dump({
        "method": "app-store-connect", "destination": "export", "signingStyle": "manual",
        "teamID": os.environ["T3CODE_IOS_APPLE_TEAM_ID"], "signingCertificate": "Apple Distribution",
        "provisioningProfiles": {os.environ["T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID"]: os.environ["POCKET_PROFILE"]},
        "manageAppVersionAndBuildNumber": False, "testFlightInternalTestingOnly": True,
    }, output)
PY
PATH=/usr/bin:/bin:/usr/sbin:/sbin "$helper" -exportArchive -archivePath "$output/T3Code.xcarchive" \
  -exportOptionsPlist "$output/ExportOptions.plist" -exportPath "$output/export"
