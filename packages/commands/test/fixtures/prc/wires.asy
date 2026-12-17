settings.outformat="prc";
settings.render=0;
import three;
// Thin lines: a polyline, written as polyline wires, and a curve, written as NURBS wires.
path3 a=(0,0,0)--(1,0,0)--(1,1,0)--(1,1,1);
path3 b=(0,0,0)..(1,2,0)..(2,0,1);
draw(a,red+linewidth(0));
draw(b,blue+linewidth(0));
for(int i=0; i < length(a); ++i) write("TRUTH a "+format("%.17g",point(a,i).x)+" "+format("%.17g",point(a,i).y)+" "+format("%.17g",point(a,i).z)+" "+format("%.17g",postcontrol(a,i).x)+" "+format("%.17g",postcontrol(a,i).y)+" "+format("%.17g",postcontrol(a,i).z)+" "+format("%.17g",precontrol(a,i+1).x)+" "+format("%.17g",precontrol(a,i+1).y)+" "+format("%.17g",precontrol(a,i+1).z)+" "+format("%.17g",point(a,i+1).x)+" "+format("%.17g",point(a,i+1).y)+" "+format("%.17g",point(a,i+1).z));
for(int i=0; i < length(b); ++i) write("TRUTH b "+format("%.17g",point(b,i).x)+" "+format("%.17g",point(b,i).y)+" "+format("%.17g",point(b,i).z)+" "+format("%.17g",postcontrol(b,i).x)+" "+format("%.17g",postcontrol(b,i).y)+" "+format("%.17g",postcontrol(b,i).z)+" "+format("%.17g",precontrol(b,i+1).x)+" "+format("%.17g",precontrol(b,i+1).y)+" "+format("%.17g",precontrol(b,i+1).z)+" "+format("%.17g",point(b,i+1).x)+" "+format("%.17g",point(b,i+1).y)+" "+format("%.17g",point(b,i+1).z));
