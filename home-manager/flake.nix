{
  description = "Home Manager configuration";

  inputs = {
    # Specify the source of Home Manager and Nixpkgs.
    nixpkgs.url = "https://flakehub.com/f/NixOS/nixpkgs/0.2605";
    unstable-pkgs.url = "https://flakehub.com/f/NixOS/nixpkgs/0.2605";

    # Use the latest version of Home Manager
    home-manager.url = "github:nix-community/home-manager/release-26.05";
    home-manager.inputs.nixpkgs.follows = "nixpkgs";

    # Custom Drafteame derivations (node, pnpm, go, python, ...).
    draftea-nixpkgs.url = "github:Drafteame/nixpkgs";
    draftea-nixpkgs.inputs.nixpkgs.follows = "nixpkgs";

    # Deployment CLI for Lambda services (prebuilt release binary).
    draft-deploy.url = "github:Drafteame/draft-deploy";
    draft-deploy.inputs.nixpkgs.follows = "nixpkgs";

    # # extra flakes
    # draft.url = "github:Drafteame/draft";
    # draft.inputs.nixpkgs.follows = "nixpkgs";

    # taskrun.url = "github:Drafteame/taskrun";
    # taskrun.inputs.nixpkgs.follows = "nixpkgs";

    # modcheck.url = "github:Drafteame/modcheck";
    # modcheck.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = {
    nixpkgs
    , unstable-pkgs
    , home-manager
    , draftea-nixpkgs
    , draft-deploy

    # extra flakes
    # , draft
    # , taskrun
    # , modcheck

    , ...
  }:
    let
      system = "aarch64-darwin";

      pkgs = nixpkgs.legacyPackages.${system}.extend (final: prev: {
        # go = unstable-pkgs.legacyPackages.${system}.go;
        # go-mockery = unstable-pkgs.legacyPackages.${system}.go-mockery;
        # inetutils-2.7 fails to compile with clang-21 on macOS in nixos-25.11 (revalidate on 26.05)
        inetutils = unstable-pkgs.legacyPackages.${system}.inetutils;
        # devenv moves fast; always take it from the unstable channel
        devenv = unstable-pkgs.legacyPackages.${system}.devenv;
        # direnv-2.37.1 fish tests get killed during build on macOS (nixos-25.11, revalidate on 26.05)
        direnv = prev.direnv.overrideAttrs (_: { doCheck = false; });
      });

      helpers = import ./helpers { inherit pkgs home-manager; };
      inherit (helpers.filesystem) listDirModules listProfiles;
      inherit (helpers.profiles)
        collectGlobalModules
        buildConfigurations
        loadUserModules
        loadCustomTemplate
        loadProfileModule;

      profiles = listProfiles ./profiles;
      commonModules = [ ./home.nix ] ++ listDirModules ./global;
      profileGlobals = collectGlobalModules profiles;
    in
    {
      homeConfigurations = buildConfigurations {
        inherit profiles commonModules profileGlobals;

        # Each entry is a `profile -> module | list of modules` loader.
        # Add a new custom module by appending a loader to this list.
        moduleSources = [
          loadUserModules
          (loadCustomTemplate { template = ./modules/custom/git.nix; name = "git"; })
          (loadCustomTemplate { template = ./modules/custom/zsh.nix; name = "zsh"; importArgs = { inherit pkgs; }; })
          (loadProfileModule { name = "import-flakes"; importArgs = { inherit system; }; })
        ];

        # Flake inputs made available to every module via extraSpecialArgs.
        extraSpecialArgs = {
          inherit draftea-nixpkgs draft-deploy;
        };
      };
    };
}