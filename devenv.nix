{ pkgs, ... }:

{
  packages = with pkgs; [
    git
    nodejs_24
    just
    stdenv.cc.cc.lib
  ];
  languages.javascript = {
    enable = true;
    package = pkgs.nodejs_24;
    corepack.enable = true;
    pnpm = {
      enable = true;
      install.enable = false;
    };
  };
  languages.typescript = {
    enable = true;
  };
}
