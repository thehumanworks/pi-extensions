{
  description = "Pi persistent reasoning development and model checks";
  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-26.05/nixexprs.tar.xz";

  outputs = { nixpkgs, ... }:
    let
      eachSystem = nixpkgs.lib.genAttrs [
        "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin"
      ];
      forSystem = system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          node = pkgs.nodejs_24;
          # Both released CLI bundles load jiti externally for extensions.
          jiti = pkgs.fetchurl {
            url = "https://registry.npmjs.org/jiti/-/jiti-2.7.0.tgz";
            hash = "sha512-AC/7JofJvZGrrneWNaEnJeOLUx+JlGt7tNa0wZiRPT4MY1wmfKjt2+6O2p2uz2+skll8OZZmJMNqeke7kKbNgQ==";
          };
          cli = version: hash:
            let
              src = pkgs.fetchurl {
                url = "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-${version}.tgz";
                inherit hash;
              };
            in pkgs.runCommand "pi-test-${version}" { nativeBuildInputs = [ node ]; } ''
              mkdir -p "$out/node_modules/jiti"
              tar -xzf ${src} -C "$out" --strip-components=1 package/dist/bundle package/package.json
              tar -xzf ${jiti} -C "$out/node_modules/jiti" --strip-components=1
              test "$(HOME=$TMPDIR node "$out/dist/bundle/cli.js" --version)" = "${version}"
            '';
          minimum = cli "1.4.0" "sha512-Z41LpZ3yYHSC/UUps6Mr39UMFPwH8elhJBG9DY1P7kuzsE5qSK/6eMj2EHzO5evJRQWLbKSqUMw+4nCNtIyiQg==";
          current = cli "1.10.0" "sha512-9300XHCA+1ZeRH8QeDhA2JVKhDhRAtyUZ5/goIzDMy0dfmNH+K4/wtLZczrSy10KyULW3c2a6E8XLmHqr6rArg==";
        in {
          shell = pkgs.mkShellNoCC {
            packages = [ node pkgs.tlaplus18 pkgs.bun ];
            PI_TEST_MINIMUM = "${minimum}/dist/bundle/cli.js";
            PI_TEST_CURRENT = "${current}/dist/bundle/cli.js";
          };
          checks = {
            inherit minimum current;
            completion = pkgs.runCommand "check-persistent-completion" {
              nativeBuildInputs = [ pkgs.tlaplus18 node ];
            } ''
              cp -r ${./spec} spec
              mkdir src
              cp ${./src/state.ts} src/state.ts
              cp ${./src/decision.ts} src/decision.ts
              cp ${./src/responses.ts} src/responses.ts
              bash spec/check.sh
              touch "$out"
            '';
          };
        };
    in {
      devShells = eachSystem (system: { default = (forSystem system).shell; });
      checks = eachSystem (system: (forSystem system).checks);
    };
}
