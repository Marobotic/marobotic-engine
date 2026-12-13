# Adds Vault's AutoFill extension to the Xcode project `tauri ios init` generated (XcodeGen spec), and
# embeds it in the app. Run in src-tauri/gen/apple after the sources are copied (see vault-ios.yml):
#   ruby ../../../ios/add-autofill-target.rb project.yml <version>
require "yaml"

path, version = ARGV
spec = YAML.load_file(path)
targets = spec.fetch("targets")
app_name, app = targets.find { |name, _| name.end_with?("_iOS") }
abort "no _iOS app target in #{path}" unless app

targets["VaultAutoFill"] = {
  "type" => "app-extension",
  "platform" => "iOS",
  "deploymentTarget" => "17.0",
  "sources" => [{ "path" => "VaultAutoFill/Sources" }],
  "dependencies" => [
    { "sdk" => "AuthenticationServices.framework" },
    { "sdk" => "LocalAuthentication.framework" },
  ],
  "settings" => {
    "base" => {
      "PRODUCT_BUNDLE_IDENTIFIER" => "dev.marobotic.vault.autofill",
      "PRODUCT_NAME" => "VaultAutoFill",
      "INFOPLIST_FILE" => "VaultAutoFill/Info.plist",
      "GENERATE_INFOPLIST_FILE" => "NO",
      "MARKETING_VERSION" => version,
      "CURRENT_PROJECT_VERSION" => version,
      "SWIFT_VERSION" => "5.0",
      "TARGETED_DEVICE_FAMILY" => "1,2",
      "ARCHS" => "arm64",
      "SKIP_INSTALL" => "YES",
      "APPLICATION_EXTENSION_API_ONLY" => "YES",
      "LD_RUNPATH_SEARCH_PATHS" => "$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks",
    },
  },
}

deps = (app["dependencies"] ||= [])
deps << { "target" => "VaultAutoFill", "embed" => true, "codeSign" => false }
deps << { "sdk" => "AuthenticationServices.framework" }
deps << { "sdk" => "LocalAuthentication.framework" }

File.write(path, spec.to_yaml)
puts "#{app_name} embeds VaultAutoFill (#{version})"
