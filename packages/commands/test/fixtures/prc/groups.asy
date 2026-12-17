settings.outformat="prc";
settings.render=0;
import three;
// Groups with names, and a patch drawn through a transform.
begingroup3("first");
triple[] v={(0,0,0),(1,0,0),(0,1,0),(0,0,1)};
int[][] vi={{0,2,1},{0,1,3},{0,3,2},{1,2,3}};
draw(v,vi,red);
endgroup3();
begingroup3("second");
draw(shift(5,0,0)*rotate(90,Z)*scale(2,1,1)*surface(patch(new triple[][] {{(0,0,0),(0,1,0),(0,2,0),(0,3,0)},{(1,0,0),(1,1,1),(1,2,1),(1,3,0)},{(2,0,0),(2,1,1),(2,2,1),(2,3,0)},{(3,0,0),(3,1,0),(3,2,0),(3,3,0)}})),blue,render(compression=0));
endgroup3();
