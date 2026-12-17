settings.outformat="prc";
settings.render=0;
import three;
// The octahedron at the origin, a color at each vertex.
triple c=(0,0,0);
triple[] v={c+(1,0,0),c+(-1,0,0),c+(0,1,0),c+(0,-1,0),c+(0,0,1),c+(0,0,-1)};
int[][] vi={{0,2,4},{2,1,4},{1,3,4},{3,0,4},{2,0,5},{1,2,5},{3,1,5},{0,3,5}};
pen[] p={red,green,blue,yellow,cyan,magenta};
draw(v,vi,p=p,pi=vi);
