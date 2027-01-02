require "minitest/autorun"
require "yaml"
require "fileutils"
require "open3"
require "tmpdir"

class DesktopPermissionsTest < Minitest::Test
  MAIN = "github.ref == 'refs/heads/main'"
  STUDIO_DISPATCH = "github.event_name == 'repository_dispatch' && github.event.action == 'scarlet-stable' && " \
                    "vars.SCARLET_BATCH_RELEASES == 'true' && github.actor == 'mberman84' && " \
                    "github.event.client_payload.revision == github.sha"
  SIGNING_ENABLED = "(vars.SCARLET_STABLE_RELEASES == 'true' || vars.SCARLET_STABLE_RELEASES == 'macos-signed')"
  RELEASE_SOURCE = "#{MAIN} && #{STUDIO_DISPATCH} && #{SIGNING_ENABLED}"
  STABLE_RELEASE = "${{ #{RELEASE_SOURCE} && (needs.version.outputs.signing == 'true' || needs.version.outputs.signing == 'macos-signed') }}"

  def setup
    workflows = File.expand_path("../workflows", __dir__)
    @entry = YAML.safe_load(File.read(File.join(workflows, "desktop.yml")), aliases: true)
    @jobs = @entry.fetch("jobs")
    workflow = YAML.safe_load(File.read(File.join(workflows, "desktop-build.yml")), aliases: true)
    @installer_secrets = (workflow["on"] || workflow.fetch(true)).fetch("workflow_call").fetch("secrets")
    installers = workflow.fetch("jobs")
    @build = installers.fetch("build")
    @shell_tests = installers.fetch("shell-tests")
    @ci = YAML.safe_load(File.read(File.join(workflows, "ci.yml")), aliases: true).fetch("jobs")
    @linux_workflow = YAML.safe_load(File.read(File.join(workflows, "linux-desktop.yml")))
    @linux = @linux_workflow.fetch("jobs").fetch("ubuntu")
    @fedora = @linux_workflow.fetch("jobs").fetch("fedora")
  end

  def test_parallel_release_optimization_applies_to_all_installers
    setup = @build.fetch("steps").find { |step| step["uses"] == "./.github/actions/setup" }
    assert_equal "thin", @build.dig("env", "CARGO_PROFILE_RELEASE_LTO")
    assert_equal 8, @build.dig("env", "CARGO_PROFILE_RELEASE_CODEGEN_UNITS")
    assert_equal "${{ matrix.triple }}-thin-8", setup.dig("with", "rust-cache-key")
    linux_setup = @linux.fetch("steps").find { |step| step["uses"] == "./.github/actions/setup" }
    assert_equal "thin", @linux.dig("env", "CARGO_PROFILE_RELEASE_LTO")
    assert_equal 8, @linux.dig("env", "CARGO_PROFILE_RELEASE_CODEGEN_UNITS")
    assert_equal "linux-desktop-amd64-thin-8", linux_setup.dig("with", "rust-cache-key")
    assert_equal "thin", @fedora.dig("env", "CARGO_PROFILE_RELEASE_LTO")
    assert_equal 8, @fedora.dig("env", "CARGO_PROFILE_RELEASE_CODEGEN_UNITS")
    refute_includes @shell_tests.to_s, "CARGO_PROFILE_RELEASE_LTO"
    installers = @build.fetch("steps").find { |step| step["name"] == "Build installers" }
    assert_includes installers.dig("with", "args"), "--bundles app"
  end

  def test_main_builds_all_installers
    # Psych versions using YAML 1.1 read the key 'on' as true.
    trigger = @entry["on"] || @entry.fetch(true)
    refute trigger.key?("push"), "Merging a PR must not start a release"
    assert_equal %w[aarch64-apple-darwin x86_64-apple-darwin x86_64-pc-windows-msvc],
      @build.dig("strategy", "matrix", "include").map { |target| target.fetch("triple") }.sort
    assert_equal false, @build.dig("strategy", "fail-fast")
    assert_equal "${{ needs.version.outputs.version }}", @jobs.dig("build", "with", "version")
    assert_equal "${{ needs.version.outputs.version }}", @jobs.fetch("publish").fetch("steps").last.dig("env", "RELEASE_VERSION")
    # Ubuntu builds the same version in the same run, so it ships in the same stable release.
    assert_equal "./.github/workflows/linux-desktop.yml", @jobs.dig("linux", "uses")
    assert_equal "${{ needs.version.outputs.version }}", @jobs.dig("linux", "with", "version")
    assert_equal "${{ !inputs.early_access_version }}", @jobs.dig("linux", "if")
    assert_equal "${{ inputs.version }}", @linux.dig("env", "RELEASE_VERSION")
    assert_equal "stable", @linux.dig("env", "SCARLET_RELEASE_CHANNEL")
    feed = @linux.fetch("steps").index { |step| step["name"] == "Select the public app's update feed" }
    package = @linux.fetch("steps").index { |step| step["name"] == "Build the Debian package" }
    assert_operator feed, :<, package
  end

  def test_installer_jobs_reuse_the_helper_and_build_the_interface_for_the_right_channel
    assert_equal "${{ inputs.early_access && 'early-access' || 'stable' }}", @build.dig("env", "INSTALLER_CHANNEL")
    [[@build, "${{ matrix.triple }}"], [@linux, "${{ env.TARGET }}"]].each do |job, target|
      steps = job.fetch("steps")
      helper = steps.find { |step| step["uses"] == "./.github/actions/build-net" }
      assert_equal target, helper.dig("with", "target")
      renderer = steps.find { |step| step["run"].to_s.include?("pnpm -r build") }
      prepare = steps.find { |step| step["run"].to_s.include?("node .github/scripts/prepare-desktop-build.mjs") }
      assert_operator steps.index(renderer), :<, steps.index(prepare)
      assert_operator steps.index(helper), :<, steps.index(prepare)
      next if job == @linux
      [renderer, prepare].each do |step|
        assert_equal "${{ env.INSTALLER_CHANNEL }}", step.dig("env", "SCARLET_RELEASE_CHANNEL")
      end
    end
  end

  def test_every_installer_target_tests_its_stamped_shell_in_parallel_before_publish
    assert_equal @build.fetch("strategy"), @shell_tests.fetch("strategy")
    refute @shell_tests.key?("needs")
    refute @build.key?("needs")
    refute_includes @shell_tests.to_s, "secrets."
    assert_includes @jobs.dig("publish", "needs"), "build"
    stamp = @build.fetch("steps").find { |step| step["name"] == "Stamp the shared release version before building" }
    assert_includes @shell_tests.fetch("steps"), stamp
    assert_equal @build.dig("env", "RELEASE_VERSION"), @shell_tests.dig("env", "RELEASE_VERSION")
    assert_equal "cargo test --locked --target ${{ matrix.triple }}", @shell_tests.fetch("steps").last.fetch("run")
    refute_includes @build.to_s, "cargo test --target"
  end

  def test_prs_report_a_fast_check_independent_of_full_platform_tests
    workflow = YAML.safe_load(File.read(File.expand_path("../workflows/pr-checks.yml", __dir__)))
    trigger = workflow["on"] || workflow.fetch(true)
    refute trigger.fetch("pull_request").key?("paths"), "Every PR needs a check result, including documentation changes"
    assert_equal({"contents" => "read"}, workflow.fetch("permissions"))
    assert_equal true, workflow.fetch("concurrency").fetch("cancel-in-progress")
    fast = workflow.fetch("jobs").fetch("fast")
    assert_equal "Build, type-check and smoke tests", fast.fetch("name")
    assert_equal "ubuntu-latest", fast.fetch("runs-on")
    refute fast.key?("needs")
    full = workflow.fetch("jobs").fetch("platforms")
    assert_equal "./.github/workflows/ci.yml", full.fetch("uses")
    refute full.key?("needs")
  end

  def test_closing_a_pr_cancels_its_checks_without_starting_another_build
    workflow = YAML.safe_load(File.read(File.expand_path("../workflows/pr-checks.yml", __dir__)))
    trigger = workflow["on"] || workflow.fetch(true)
    assert_equal %w[opened synchronize reopened closed].sort, trigger.fetch("pull_request").fetch("types").sort
    # The close joins the open PR's group, so it cancels what still runs there.
    assert_equal "pr-checks-${{ github.event.number }}", workflow.fetch("concurrency").fetch("group")
    assert_equal true, workflow.fetch("concurrency").fetch("cancel-in-progress")
    workflow.fetch("jobs").each_value { |job| assert_equal "github.event.action != 'closed'", job.fetch("if") }
  end

  def test_reusable_ci_does_not_leave_checkout_credentials_for_builds_or_tests
    %w[changes linux-render linux-web linux-server linux-other macos-run macos-engine
       windows-render windows-web windows-other windows-rust windows-engine-shard].each do |name|
      steps = @ci.fetch(name).fetch("steps")
      checkouts = steps.select { |step| step["uses"].to_s.start_with?("actions/checkout@") }
      refute_empty checkouts, name
      checkouts.each { |step| assert_equal false, step.dig("with", "persist-credentials"), name }
    end
  end

  def test_prs_compile_and_test_the_desktop_shell
    changes = @ci.fetch("changes")
    assert_equal "ubuntu-latest", changes.fetch("runs-on")
    assert_equal %w[macos other python render rust server web], changes.fetch("outputs").keys.sort

    macos_run = @ci.fetch("macos-run")
    assert_equal "macos-26", macos_run.fetch("runs-on")
    assert_equal "${{ needs.changes.outputs.rust == 'true' }}", macos_run.dig("env", "RUST_TESTS")
    assert_equal "${{ env.RUST_TESTS }}", macos_run.fetch("steps").find { |s| s["uses"] == "./.github/actions/setup" }.dig("with", "rust")
    assert_includes macos_run.fetch("steps").find { |s| s["name"] == "Rust tests" }.fetch("run"), "cargo test --locked"
    mac_pr = macos_run.fetch("steps").select { |step| step["if"] == "github.event_name == 'pull_request'" }.map { |step| step["run"] }
    assert_includes mac_pr, "node scripts/run-macos-pr-tests.mjs"
    mac_full = macos_run.fetch("steps").select { |step| step["if"] == "github.event_name != 'pull_request'" }.map { |step| step["run"] }
    assert_includes mac_full, "pnpm --filter @scarlet/web test"
    assert_includes mac_full, "pnpm -r --filter '!@scarlet/web' --filter '!@scarlet/server' test"

    win_rust = @ci.fetch("windows-rust")
    assert_equal "windows-latest", win_rust.fetch("runs-on")
    assert_equal true, win_rust.fetch("steps").find { |s| s["uses"] == "./.github/actions/setup" }.dig("with", "rust")
    assert_includes win_rust.fetch("steps").find { |s| s["name"] == "Rust tests" }.fetch("run"), "cargo test --locked"

    # Every sharded job runs all shards 1..N without gaps.
    {
      "linux-render" => 3, "linux-web" => 2, "linux-server" => 2,
      "windows-render" => 4, "windows-web" => 2, "windows-engine-shard" => 10,
    }.each do |name, count|
      job = @ci.fetch(name)
      assert_equal (1..count).to_a, job.dig("strategy", "matrix", "shard"), name
      assert_equal 1, job.fetch("steps").count { |s| s["run"].to_s.include?("--shard=${{ matrix.shard }}/#{count}") }, name
    end

    # Required branch-protection summary context names stay intact even when unaffected scopes are skipped.
    assert_equal "Build and test (Linux)", @ci.fetch("linux").fetch("name")
    assert_equal %w[changes linux-render linux-web linux-server linux-other], @ci.fetch("linux").fetch("needs")
    assert_equal "Build and test (macOS)", @ci.fetch("macos").fetch("name")
    assert_equal %w[changes macos-run], @ci.fetch("macos").fetch("needs")
    assert_equal "Build and test (Windows)", @ci.fetch("windows").fetch("name")
    assert_equal %w[changes windows-render windows-web windows-other windows-rust], @ci.fetch("windows").fetch("needs")
    assert_equal "Build and test (Windows engine)", @ci.fetch("windows-engine").fetch("name")
    assert_equal %w[changes windows-engine-shard], @ci.fetch("windows-engine").fetch("needs")
  end

  def test_full_mac_engine_suite_runs_in_parallel_only_on_main
    macos = @ci.fetch("macos-run")
    engine = @ci.fetch("macos-engine")
    assert_equal "#{MAIN} && github.event_name == 'repository_dispatch'", engine.fetch("if")
    refute engine.key?("needs")
    refute engine.key?("continue-on-error")
    assert_equal macos.fetch("runs-on"), engine.fetch("runs-on")
    assert_includes engine.fetch("steps").map { |s| s["run"] }, "pnpm --filter @scarlet/server... build"
    assert_includes engine.fetch("steps").map { |s| s["run"] }, "pnpm --filter @scarlet/server test"
    assert_includes @jobs.dig("publish", "needs"), "ci"
  end

  def test_release_watchdog_uses_minimal_permissions_and_targets_main_desktop
    watchdog = YAML.safe_load(File.read(File.expand_path("../workflows/release-watchdog.yml", __dir__)))
    trigger = watchdog["on"] || watchdog.fetch(true)
    assert_equal ["Desktop"], trigger.dig("workflow_run", "workflows")
    assert_equal ["main"], trigger.dig("workflow_run", "branches")
    assert_equal({"actions" => "write", "contents" => "read", "issues" => "write"}, watchdog.fetch("permissions"))
    assert_equal false, watchdog.dig("concurrency", "cancel-in-progress")
    refute_includes watchdog.to_s, "secrets."
    assert_equal false, watchdog.dig("jobs", "watch", "steps").first.dig("with", "persist-credentials")
  end

  def test_winget_checks_the_publisher_without_sharing_its_token_with_repository_code
    workflow = YAML.safe_load(File.read(File.expand_path("../workflows/winget.yml", __dir__)))
    assert_equal({"contents" => "read"}, workflow.fetch("permissions"))
    prepare, verify, submit = workflow.fetch("jobs").values_at("prepare", "verify", "submit")
    [prepare, verify].each { |job| refute_includes job.to_s, "secrets." }
    assert_includes submit.fetch("if"), "github.event_name == 'schedule'"
    assert_includes submit.fetch("if"), "github.ref == 'refs/heads/main'"
    assert_equal "release", submit.fetch("environment")
    steps = submit.fetch("steps")
    assert_equal [steps.first, steps.last], steps.select { |step| step.to_s.include?("secrets.") }
    assert_includes steps.first.fetch("run"), "https://api.github.com/user"
    check = steps.find { |step| step["id"] == "check" }
    assert_equal "node .github/scripts/winget-submissions.mjs", check.fetch("run")
    assert_equal "${{ github.token }}", check.dig("env", "GH_TOKEN")
    assert_equal "${{ steps.publisher.outputs.id }}", check.dig("env", "PUBLISHER_ID")
    assert_equal "steps.check.outputs.submit == 'true'", steps.last.fetch("if")
    assert_includes steps.last.fetch("run"), "wingetcreate.exe submit"
  end

  def test_the_weekly_price_refresh_runs_its_code_without_the_push_token
    prices = YAML.safe_load(File.read(File.expand_path("../workflows/model-prices.yml", __dir__)))
    refresh, propose = prices.fetch("jobs").values_at("refresh", "propose")
    assert_equal({"contents" => "read"}, prices.fetch("permissions"))
    assert_equal({"contents" => "read"}, refresh.fetch("permissions"))
    assert_equal({"contents" => "write", "pull-requests" => "write"}, propose.fetch("permissions"))
    assert_equal "refresh", propose.fetch("needs")
    # The job that installs and runs the workspace's code never sees a token that can push.
    refute_match(/secrets\.|github\.token/, refresh.to_s)
    [prices, refresh, propose].each { |where| refute where.key?("env") && where.fetch("env").key?("GH_TOKEN") }
    # No checkout leaves a token in .git/config for a later step to read.
    [refresh, propose].each do |job|
      checkout = job.fetch("steps").first
      assert checkout.fetch("uses").start_with?("actions/checkout@")
      assert_equal({"persist-credentials" => false}, checkout.fetch("with"))
    end
    # The job that can push runs none of the workspace's code, and only its last step holds the token.
    steps = propose.fetch("steps")
    refute(steps.any? { |step| step["uses"].to_s.start_with?("./") })
    refute_match(/\b(pnpm|npm|npx|node|tsx|vitest)\b/, steps.map { |step| step["run"].to_s }.join("\n"))
    assert_equal [steps.last], steps.select { |step| step.to_s.match?(/secrets\.|github\.token/) }
    assert_equal "${{ secrets.MODEL_PRICES_TOKEN || github.token }}", steps.last.dig("env", "GH_TOKEN")
    assert_includes steps.last.fetch("run"), "gh auth setup-git"
  end

  def test_every_action_outside_the_repository_is_pinned_to_a_commit
    files = Dir[File.expand_path("../{workflows,actions}/**/*.yml", __dir__)]
    refute_empty files
    files.each do |file|
      File.read(file).scan(/^\s*-?\s*uses:\s*(\S+)(.*)$/).each do |action, comment|
        next if action.start_with?("./")
        assert_match(/@[0-9a-f]{40}\z/, action, "#{File.basename(file)} uses #{action} by a tag or branch")
        assert_match(/\A\s+# \S+/, comment, "#{File.basename(file)} pins #{action} without naming its version")
      end
    end
  end

  def test_only_authorized_signed_studio_requests_start_stable_releases
    trigger = @entry["on"] || @entry.fetch(true)
    assert_equal %w[repository_dispatch workflow_dispatch], trigger.keys.sort
    assert_equal({"types" => ["scarlet-stable"]}, trigger.fetch("repository_dispatch"))
    assert_equal "${{ #{RELEASE_SOURCE} && format('Scarlet stable {0}', github.sha) || format('Desktop {0} {1}', github.event_name, github.sha) }}",
      @entry.fetch("run-name")
    # The only two jobs without prerequisites own the event gates. Ignored
    # or stale requests never allocate an installer or CI runner.
    assert_equal %w[ci version], @jobs.select { |_, job| !job.key?("needs") }.keys.sort
    assert_equal RELEASE_SOURCE, @jobs.dig("ci", "if")
    assert_equal "github.event_name == 'workflow_dispatch' || (#{RELEASE_SOURCE})", @jobs.dig("version", "if")
    %w[build linux].each { |job| assert_equal "version", @jobs.dig(job, "needs") }
    refute @jobs.fetch("build").key?("if")
    assert_equal "${{ !inputs.early_access_version }}", @jobs.dig("linux", "if")
  end

  def test_stable_builds_serialize_in_one_slot_and_share_one_publish_queue
    # Every signed retry shares the release slot. Manual builds and ignored
    # dispatches cannot cancel an active release or displace one waiting.
    assert_equal "${{ github.workflow }}-${{ #{RELEASE_SOURCE} && 'stable' || github.run_id }}",
      @entry.dig("concurrency", "group")
    assert_equal false, @entry.dig("concurrency", "cancel-in-progress")
    assert_equal({"group" => "publish-desktop-stable", "queue" => "max"}, @jobs.dig("publish", "concurrency"))
    # The Linux package runs inside Desktop's group. A group of its own named after the calling workflow would wait on
    # the run that called it.
    refute @linux_workflow.key?("concurrency")
    trigger = @linux_workflow["on"] || @linux_workflow.fetch(true)
    assert_equal %w[workflow_call workflow_dispatch], trigger.keys.sort
    refute_equal @entry.fetch("name"), @linux_workflow.fetch("name")
  end

  def test_checks_and_native_builds_have_read_only_repository_access
    youtube_secret = {"SCARLET_YOUTUBE_CLIENT_SECRET" => "${{ secrets.SCARLET_YOUTUBE_CLIENT_SECRET }}"}
    assert_equal({"contents" => "read"}, @entry.fetch("permissions"))
    %w[build version].each { |name| refute @jobs.fetch(name).key?("permissions") }
    refute @build.key?("permissions")
    apple_names = %w[APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID]
    apple_secrets = apple_names.to_h { |name| [name, "${{ secrets.#{name} }}"] }
    azure_names = %w[AZURE_TENANT_ID AZURE_CLIENT_ID AZURE_CLIENT_SECRET]
    azure_secrets = azure_names.to_h { |name| [name, "${{ secrets.#{name} }}"] }
    assert_equal youtube_secret.merge(apple_secrets, azure_secrets), @jobs.fetch("build").fetch("secrets")
    apple_names.each { |name| assert_equal true, @installer_secrets.dig(name, "required"), name }
    # A release can sign the Mac apps alone.
    azure_names.each { |name| assert_equal false, @installer_secrets.dig(name, "required"), name }
    # A secret the build reads arrives empty unless it is declared there and forwarded by name.
    assert_equal [@build, @shell_tests].to_s.scan(/secrets\.([A-Z0-9_]+)/).flatten.uniq.sort, @installer_secrets.keys.sort
    assert_equal youtube_secret, @jobs.fetch("linux").fetch("secrets")
    refute @jobs.fetch("linux").key?("permissions")
    assert_equal({"contents" => "read"}, @linux_workflow.fetch("permissions"))
    linux_secrets = @linux_workflow.to_s.scan(/secrets\.[A-Z0-9_]+/).uniq
    assert_equal ["secrets.SCARLET_YOUTUBE_CLIENT_SECRET"], linux_secrets
    linux_secret_steps = @linux.fetch("steps").select { |step| step.to_s.include?("secrets.") }
    assert_equal ["Build the engine sidecar (Node SEA)"], linux_secret_steps.map { |step| step.fetch("name") }
    build_youtube_steps = @build.fetch("steps").select { |step| step.to_s.include?("secrets.SCARLET_YOUTUBE_CLIENT_SECRET") }
    assert_equal ["Build the engine sidecar (Node SEA)"], build_youtube_steps.map { |step| step.fetch("name") }
    assert_equal STABLE_RELEASE, @jobs.dig("build", "with", "release")
    assert_equal "${{ !inputs.release || (!inputs.early_access && #{RELEASE_SOURCE}) }}", @build.fetch("if")
    assert_equal "${{ inputs.release && matrix.sign && 'release' || 'desktop-build' }}", @build.fetch("environment")
    secret_steps = @build.fetch("steps").select { |step| step.to_s.include?("secrets.APPLE_") }
    assert_equal ["inputs.release && matrix.sign && runner.os == 'macOS'"], secret_steps.map { |step| step.fetch("if") }
    assert_equal apple_secrets, secret_steps.first.fetch("env")
    windows_steps = @build.fetch("steps").select { |step| step.to_s.include?("secrets.AZURE_") }
    assert_equal ["inputs.release && matrix.sign && runner.os == 'Windows'"], windows_steps.map { |step| step.fetch("if") }
    assert_equal azure_secrets, windows_steps.first.fetch("env").slice(*azure_names)
    refute_includes @build.to_s, "secrets.TAURI_SIGNING_PRIVATE_KEY"
    publish = @jobs.fetch("publish")
    assert_equal "release", publish.fetch("environment")
    updater_steps = publish.fetch("steps").select { |step| step.to_s.include?("secrets.TAURI_SIGNING_PRIVATE_KEY") }
    assert_equal 1, updater_steps.length
    signing = updater_steps.first
    assert_includes signing.fetch("run"), 'signer sign --app-version "$RELEASE_VERSION"'
    assert_operator publish.fetch("steps").index(signing), :<, publish.fetch("steps").index { |step| step.fetch("name", "").start_with?("Verify the update signatures") }
    [@jobs.fetch("version"), @build, @jobs.fetch("publish")].each do |job|
      assert_equal false, job.fetch("steps").first.fetch("with").fetch("persist-credentials")
    end
    # Signing re-bundles what the installer build made. Its bundle hook (build tools and dependency scripts) already ran
    # there with no secrets, and doesn't run again beside the signing identity, the Apple ID or the Azure secret.
    mac = File.read(File.expand_path("../scripts/sign-macos-release.sh", __dir__))
    bundles = mac.lines.grep(/tauri bundle/)
    assert_equal 1, bundles.length
    assert_includes bundles.first, %q(--config '{"build":{"beforeBundleCommand":""}}')
    windows = @build.fetch("steps").find { |step| step["name"] == "Sign the Windows application and installers" }.fetch("run")
    assert_match(/@\{ build = @\{ beforeBundleCommand = '' \}; bundle = @\{ windows = /, windows)
    assert_includes windows.lines.grep(/tauri bundle/).first, '--config "$config"'
  end

  def test_mac_signing_can_publish_without_granting_windows_the_release_environment
    resolve = @jobs.fetch("version").fetch("steps").last
    assert_includes resolve.fetch("run"), 'true|macos-signed) echo "signing=$SIGNING"'
    refute_includes resolve.fetch("run"), "updater-signed"
    assert_equal "${{ needs.version.outputs.signing == 'true' }}", @jobs.dig("build", "with", "windows_signing")
    targets = @build.dig("strategy", "matrix", "include")
    targets.each do |target|
      expected = target.fetch("triple").end_with?("-apple-darwin") ? "release" : "windows_signing"
      assert_equal "${{ inputs.#{expected} }}", target.fetch("sign")
    end
    assert_equal "${{ needs.version.outputs.signing }}", @jobs.fetch("publish").fetch("steps").last.dig("env", "RELEASE_SIGNING")
  end

  def test_mac_releases_keep_the_same_identity_and_seal_the_main_revision
    signer = File.expand_path("../scripts/sign-macos-release.sh", __dir__)
    script = File.read(signer)
    env = %w[APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_ID APPLE_PASSWORD].to_h { |key| [key, "unused"] }
    # No external command should run with a different Apple team.
    env.merge!("PATH" => "", "APPLE_SIGNING_IDENTITY" => "Developer ID Application: Test",
               "APPLE_TEAM_ID" => "OTHERTEAM1", "GITHUB_SHA" => "a" * 40)
    out, _, status = Open3.capture3(env, "/bin/bash", signer)
    refute status.success?
    assert_includes out, "Apple team"
    assert_includes script, '[[ "$APPLE_TEAM_ID" == "7QD2M4T98P" ]]'
    assert_includes script, 'identifier "com.forwardfuture.scarlet"'
    assert_includes script, 'certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
    assert_operator script.index('plutil -insert ScarletSourceRevision -string "$GITHUB_SHA"'), :<, script.index("tauri bundle")
    assert_operator script.index('plutil -insert ScarletStableRelease -bool true'), :<, script.index("tauri bundle")
    revision = '$(plutil -extract ScarletSourceRevision raw -o - "$app/Contents/Info.plist") == "$GITHUB_SHA"'
    stable = '$(plutil -extract ScarletStableRelease raw -expect bool -o - "$app/Contents/Info.plist") == true'
    [revision, stable].each { |check| assert_operator script.index("tauri bundle"), :<, script.index(check) }
  end

  def test_mac_signing_checks_native_libraries_in_every_runtime_before_bundling
    release = File.read(File.expand_path("../scripts/sign-macos-release.sh", __dir__))
    assert_operator release.index("bash .github/scripts/sign-macos-libraries.sh"), :<, release.index("tauri bundle")
    signer = File.expand_path("../scripts/sign-macos-libraries.sh", __dir__)
    Dir.mktmpdir do |root|
      files = ["speaker-runtime/lib.dylib", "speaker-runtime/binding.node",
               "uhm-runtime/bin/native binding.node", "chrome-headless-shell/lib.dylib"]
      files.each do |name|
        path = File.join(root, name)
        FileUtils.mkdir_p(File.dirname(path))
        File.write(path, "")
      end
      File.write(File.join(root, "speaker-runtime/LICENSE"), "")
      stub = File.join(root, "codesign")
      File.write(stub, <<~'SH')
        #!/bin/bash
        case "$1" in
          --force) echo "signed ${!#}" ;;
          --verify) echo "verified ${!#}" ;;
          -dvv) echo "${STAMP-Timestamp=ok}" >&2 ;;
          *) exit 1 ;;
        esac
      SH
      File.chmod(0755, stub)
      env = {"PATH" => "#{root}:#{ENV.fetch('PATH')}", "APPLE_SIGNING_IDENTITY" => "test", "APPLE_TEAM_ID" => "test"}
      run = -> { Open3.capture3(env, "/bin/bash", signer, root) }
      out, err, status = run.call
      assert status.success?, err
      %w[signed verified].each do |action|
        assert_equal files.sort.map { |name| "#{action} #{root}/#{name}" }, out.lines.map(&:chomp).grep(/^#{action} /).sort
      end
      refute Open3.capture3(env.merge("STAMP" => "Signed Time=local"), "/bin/bash", signer, root).last.success?
      File.delete(File.join(root, files.last))
      refute run.call.last.success?, "An empty runtime must stop signing"
      Dir.rmdir(File.join(root, "chrome-headless-shell"))
      refute run.call.last.success?, "A failed search must stop signing"
    end
  end

  def test_mac_release_signs_the_browser_as_an_executable_before_bundling
    steps = @build.fetch("steps")
    chain = steps.find { |step| step["name"] == "Check the Apple signing chain" }
    sign = steps.find { |step| step["name"] == "Sign and notarize the Mac release" }
    assert_equal sign.fetch("if"), chain.fetch("if")
    assert_operator steps.index(chain), :<, steps.index(sign)
    refute_includes chain.to_s, "secrets."
    assert_operator chain.fetch("run").index("shasum -a 256 -c -"), :<, chain.fetch("run").index("security add-certificates")
    script = File.read(File.expand_path("../scripts/sign-macos-release.sh", __dir__))
    assert_includes script, 'chrome="$work/chrome-headless-shell"'
    assert_operator script.index('cp -p "$source_chrome" "$chrome"'), :<, script.index('codesign --verify --strict --verbose=2 "$chrome"')
    assert_operator script.index('cp -p "$chrome" "$source_chrome"'), :<, script.index("tauri bundle")
    browser = "Contents/Resources/scarlet-browser/chrome-headless-shell"
    assert_includes script, browser
    assert_includes steps.find { |step| step["name"] == "Render a page in the packaged headless browser" }.fetch("run"), browser
  end

  def test_early_access_is_an_explicit_read_only_dispatch
    trigger = @entry["on"] || @entry.fetch(true)
    input = trigger.fetch("workflow_dispatch").fetch("inputs").fetch("early_access_version")
    assert_equal "string", input.fetch("type")
    assert_equal false, input.fetch("required")
    assert_equal "${{ github.event_name == 'workflow_dispatch' && inputs.early_access_version != '' }}",
      @jobs.dig("build", "with", "early_access")
    resolve = @jobs.fetch("version").fetch("steps").last
    assert_equal "${{ inputs.early_access_version }}", resolve.dig("env", "EARLY_ACCESS_VERSION")
    assert_includes resolve.fetch("run"), 'release-version.mjs early-access "$EARLY_ACCESS_VERSION"'
    assert_includes @build.fetch("if"), "!inputs.early_access &&"
  end

  def test_only_main_can_publish_after_the_whole_matrix_passes
    publish = @jobs.fetch("publish")
    assert_equal STABLE_RELEASE, publish.fetch("if")
    assert_equal %w[version build linux ci], publish.fetch("needs")
    assert_equal "./.github/workflows/ci.yml", @jobs.dig("ci", "uses")
    assert_equal RELEASE_SOURCE, @jobs.dig("ci", "if")
    assert_equal({"contents" => "write"}, publish.fetch("permissions"))
    upload = @build.fetch("steps").find { |step| step["uses"].to_s.start_with?("actions/upload-artifact@") }
    refute upload.key?("if"), "Failed native jobs must not upload a release candidate"
    assert_equal "error", upload.fetch("with").fetch("if-no-files-found")
    linux_upload = @linux.fetch("steps").find { |step| step["name"] == "Upload the verified Linux candidate" }
    refute linux_upload.key?("if"), "A failed Linux job must not upload a release candidate"
    assert_equal "scarlet-desktop-x86_64-unknown-linux-gnu", linux_upload.dig("with", "name")
    fedora_upload = @fedora.fetch("steps").find { |step| step["name"] == "Upload the verified Fedora candidate" }
    refute fedora_upload.key?("if"), "A failed Fedora job must not upload a release candidate"
    assert_equal "error", fedora_upload.dig("with", "if-no-files-found")
    assert_operator fedora_upload.dig("with", "name"), :start_with?, "scarlet-desktop-"
    assert_equal "scarlet-desktop-*", publish.fetch("steps").find { |step| step["uses"].to_s.start_with?("actions/download-artifact@") }.dig("with", "pattern")
    signing = publish.fetch("steps").find { |step| step.to_s.include?("secrets.TAURI_SIGNING_PRIVATE_KEY") }
    assert_includes signing.fetch("run"), "Ubuntu-24.04-amd64.deb"
    assert_includes signing.fetch("run"), "Fedora-x86_64.rpm"
  end
end
