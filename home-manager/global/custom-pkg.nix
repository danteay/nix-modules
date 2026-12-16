{ draftea-nixpkgs, pkgs, ... }:

let
  inherit (pkgs.stdenv.hostPlatform) system;
in
{
  # Custom Drafteame derivations installed from the `github:Drafteame/nixpkgs`
  # flake (node, pnpm, go, python, ...). These replace the nixpkgs-provided
  # versions with the pinned binaries the Draftea tooling relies on.
  home.packages = [
    draftea-nixpkgs.packages.${system}.node
    draftea-nixpkgs.packages.${system}.pnpm
  ];
}
