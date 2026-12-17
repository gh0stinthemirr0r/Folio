settings.outformat="prc";
settings.render=0;
import three;
// A material with its colors set, and a sphere half see-through.
triple[] v={(0,0,0),(1,0,0),(0,1,0),(0,0,1)};
int[][] vi={{0,2,1},{0,1,3},{0,3,2},{1,2,3}};
draw(v,vi,material(diffusepen=rgb(0.2,0.4,0.6),emissivepen=rgb(0.1,0,0),specularpen=white,shininess=0.5));
draw(shift(2,0,0)*unitsphere,rgb(0,1,0)+opacity(0.5),render(sphere=PRCsphere));
