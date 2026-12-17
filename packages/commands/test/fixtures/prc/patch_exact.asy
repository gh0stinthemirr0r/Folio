settings.outformat="prc";
settings.render=0;
import three;
// The same patch, written as an exact NURBS surface.
triple[][] P={{(0,0,0),(1,0,1),(2,0,-1),(3,0,0)},
{(0,1,1),(1,1,2),(2,1,0),(3,1,1)},
{(0,2,-1),(1,2,0),(2,2,1),(3,2,-1)},
{(0,3,0),(1,3,1),(2,3,-1),(3,3,0)}};
draw(surface(patch(P)),red,render(compression=0));
