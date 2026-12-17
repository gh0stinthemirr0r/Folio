settings.outformat="prc";
settings.render=0;
import three;
// A square of two triangles with a normal given at each corner.
triple[] v={(0,0,0),(2,0,0),(2,2,0),(0,2,0)};
int[][] vi={{0,1,2},{0,2,3}};
triple[] n={(0,0,1),(0,0,1),(0,0,1),(0,0,1)};
draw(v,vi,n,vi,green);
