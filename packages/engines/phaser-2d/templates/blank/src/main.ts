import Phaser from "phaser";
import configData from "./config.json";

class BlankScene extends Phaser.Scene {
  constructor() {
    super("main");
  }

  create(): void {
    const { width, height } = this.scale;
    this.cameras.main.setBackgroundColor("#0d1117");
    this.add
      .text(width / 2, height / 2, "Blank Phaser 2D Project", {
        fontSize: "20px",
        color: "#9ca3af",
      })
      .setOrigin(0.5);
  }
}

export const initialConfig = configData;

new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: 1280,
  height: 720,
  backgroundColor: "#0d1117",
  scale: {
    mode: Phaser.Scale.FIT,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [BlankScene],
});
