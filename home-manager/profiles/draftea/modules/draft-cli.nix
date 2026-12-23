{
  pkgs,
  draft-deploy,
  ...
}:

{
  home.packages = [ draft-deploy.packages.${pkgs.stdenv.hostPlatform.system}.default ];

  home.file = {
    "./.draftea/draft/config.toml".source = ../../../../dotfiles/draftea/draft/config.toml;
    ".draft/dbconnect.yml".source = ../../../../dotfiles/draftea/draft/dbconnect.yml;
  };
}
