const { withEntitlementsPlist } = require("expo/config-plugins");

module.exports = function withoutIosPersonalTeamCapabilities(config) {
  return withEntitlementsPlist(config, (modConfig) => {
    if (config.ios?.infoPlist?.PocketCallbackURL) {
      modConfig.modResults["aps-environment"] = "production";
    } else {
      delete modConfig.modResults["aps-environment"];
    }
    delete modConfig.modResults["com.apple.developer.applesignin"];
    delete modConfig.modResults["com.apple.security.application-groups"];
    return modConfig;
  });
};
